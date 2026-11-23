import * as THREE from 'three';
import type {
  ConnectorKind,
  ConnectorRole,
  LegoPartDefinition,
  LegoSystemScale,
  PartConnector,
  PlacedBrick,
} from '../types/lego';
import { getPartDefinitionOrFallback } from './partsCatalogService';
import { preloadLDrawPart, resolveLDrawPath } from './ldrawLibrary';
import { HALF_STUD, LDU_SCALE } from './proceduralBricks';

const SYSTEM_PITCH = 20;
const DUPLO_PITCH = 40;
const ANTI_STUD_DEPTH = 4;
const MAX_EXTRACTION_DEPTH = 28;
const MAX_PRIMITIVE_INSTANCES = 20000;

type PrimitiveClass =
  | 'stud'
  | 'anti_stud'
  | 'duplo_stud'
  | 'duplo_anti_stud'
  | 'technic_hole'
  | 'clip'
  | 'hinge_socket'
  | 'hinge_plug';

interface ConnectorCacheEntry {
  signature: string;
  connectors: PartConnector[];
  extracted: PartConnector[] | null;
}

interface PrimitiveInstance {
  matrix: THREE.Matrix4;
  primitive: PrimitiveClass;
}

interface ParsedPrimitiveTree {
  instances: PrimitiveInstance[];
  yMax: number;
}

export interface SnapResult {
  kind: 'connector' | 'support' | 'ground';
  position: THREE.Vector3;
  rotation: THREE.Euler;
  distanceLDU: number;
  targetBrickId?: string;
  sourceConnector?: PartConnector;
  targetConnector?: PartConnector;
  targetWorldPosition: THREE.Vector3;
  targetWorldNormal: THREE.Vector3;
}

export interface SnapSearchOptions {
  partId: string;
  position: [number, number, number];
  rotation: [number, number, number];
  bricks: PlacedBrick[];
  excludeBrickIds?: Iterable<string>;
  toleranceLDU?: number;
  supportBrickId?: string;
  allowSupport?: boolean;
  allowGround?: boolean;
  supportDistanceLDU?: number;
  groundY?: number;
}

const connectorCache = new Map<string, ConnectorCacheEntry>();
const extractionPromises = new Map<string, Promise<void>>();
const failedExtractions = new Set<string>();

function partKey(partId: string): string {
  return partId.replace(/\.dat$/i, '').trim().toLowerCase();
}

function partSignature(part: LegoPartDefinition): string {
  const { lduSize, dimensions, hasStuds, category, name } = part;
  return [
    lduSize.x,
    lduSize.y,
    lduSize.z,
    dimensions.studsX,
    dimensions.studsZ,
    dimensions.heightPlates,
    hasStuds ? 1 : 0,
    category,
    name,
  ].join('|');
}

function detectSystemScale(part: LegoPartDefinition): LegoSystemScale {
  const text = `${part.id} ${part.name} ${part.category}`.toLowerCase();
  return /duplo|primo|quatro|explore|baby/.test(text) ? 'duplo' : 'system';
}

function vec3(value: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(value[0], value[1], value[2]);
}

function tuple(value: THREE.Vector3, digits: number = 4): [number, number, number] {
  const factor = 10 ** digits;
  return [
    Math.round(value.x * factor) / factor,
    Math.round(value.y * factor) / factor,
    Math.round(value.z * factor) / factor,
  ];
}

function normalizedTuple(value: THREE.Vector3): [number, number, number] {
  const length = value.length();
  if (length < 1e-6) return [0, 1, 0];
  return tuple(value.multiplyScalar(1 / length));
}

function ldrawPointToBlocchi(point: THREE.Vector3, yMax: number): THREE.Vector3 {
  return new THREE.Vector3(point.x, yMax - point.y, -point.z);
}

function ldrawVectorToBlocchi(vector: THREE.Vector3): THREE.Vector3 {
  return new THREE.Vector3(vector.x, -vector.y, -vector.z);
}

function connectorId(kind: ConnectorKind, source: 'extracted' | 'inferred', index: number): string {
  return `${kind}_${source}_${index}`;
}

function makeConnector(
  kind: ConnectorKind,
  role: ConnectorRole,
  localPosition: THREE.Vector3,
  localNormal: THREE.Vector3,
  localAxis: THREE.Vector3,
  systemScale: LegoSystemScale,
  source: 'extracted' | 'inferred',
  priority: number,
  index: number,
  radiusLDU?: number,
  depthLDU?: number,
  primitive?: string
): PartConnector {
  return {
    id: connectorId(kind, source, index),
    kind,
    role,
    localPosition: tuple(localPosition),
    localNormal: normalizedTuple(localNormal.clone()),
    localAxis: normalizedTuple(localAxis.clone()),
    systemScale,
    source,
    priority,
    radiusLDU,
    depthLDU,
    primitive,
  };
}

function roleForKind(kind: ConnectorKind): ConnectorRole {
  if (kind === 'stud' || kind === 'duplo_stud' || kind === 'technic_pin' || kind === 'axle' || kind === 'bar' || kind === 'hinge_plug') {
    return 'plug';
  }
  if (kind === 'generic_surface') return 'surface';
  if (kind === 'technic_hole' || kind === 'anti_stud' || kind === 'duplo_anti_stud' || kind === 'clip' || kind === 'hinge_socket') {
    return 'socket';
  }
  return 'axis';
}

function priorityForKind(kind: ConnectorKind): number {
  if (kind === 'stud' || kind === 'anti_stud' || kind === 'duplo_stud' || kind === 'duplo_anti_stud') return 1;
  if (kind === 'hinge_socket' || kind === 'hinge_plug') return 2;
  if (kind === 'technic_hole' || kind === 'technic_pin' || kind === 'axle' || kind === 'bar') return 3;
  if (kind === 'clip') return 4;
  return 8;
}

function connectorRadius(kind: ConnectorKind): number | undefined {
  if (kind === 'stud') return 6;
  if (kind === 'anti_stud') return 8;
  if (kind === 'duplo_stud') return 12;
  if (kind === 'duplo_anti_stud') return 16;
  if (kind === 'technic_hole') return 4;
  if (kind === 'technic_pin' || kind === 'axle' || kind === 'bar') return 2;
  if (kind === 'clip') return 3;
  return undefined;
}

function connectorDepth(kind: ConnectorKind): number | undefined {
  if (kind === 'stud' || kind === 'duplo_stud') return 4;
  if (kind === 'anti_stud' || kind === 'duplo_anti_stud') return 20;
  if (kind === 'technic_hole') return 12;
  if (kind === 'technic_pin' || kind === 'axle' || kind === 'bar') return 20;
  return undefined;
}

function classifyPrimitive(fileName: string): PrimitiveClass | null {
  const base = fileName
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/\.dat$/i, '')
    .toLowerCase();

  if (!base) return null;
  if (/stud8/.test(base)) return 'duplo_anti_stud';
  if (/stud7/.test(base)) return 'duplo_stud';
  if (/stud4/.test(base)) return 'anti_stud';
  if (/stud/.test(base)) return 'stud';
  if (/(peghole|beamhole|connhole|axlehole|axl\d*hol|npeghol|dnpeghol)/.test(base)) return 'technic_hole';
  if (base.startsWith('clip')) return 'clip';
  if (base.startsWith('dhingesocket') || base.startsWith('ddoorhinge') || base.startsWith('dtruncdoorhinge')) {
    return 'hinge_socket';
  }
  if (base.startsWith('dhingepin') || base.startsWith('ddoorhingepin')) return 'hinge_plug';
  return null;
}

function readLineNumbers(tokens: string[], start: number, count: number): number[] {
  const values: number[] = [];
  for (let i = 0; i < count; i++) {
    const parsed = Number.parseFloat(tokens[start + i]);
    if (!Number.isFinite(parsed)) return [];
    values.push(parsed);
  }
  return values;
}

function expandBounds(bounds: { min: THREE.Vector3; max: THREE.Vector3 }, point: THREE.Vector3): void {
  bounds.min.min(point);
  bounds.max.max(point);
}

function parsePrimitiveTree(
  rootPath: string,
  rootText: string,
  files: Map<string, string>
): ParsedPrimitiveTree {
  const instances: PrimitiveInstance[] = [];
  const bounds = {
    min: new THREE.Vector3(Infinity, Infinity, Infinity),
    max: new THREE.Vector3(-Infinity, -Infinity, -Infinity),
  };

  const visit = (
    currentPath: string,
    currentText: string,
    parentMatrix: THREE.Matrix4,
    collectConnectors: boolean,
    depth: number,
    stack: Set<string>
  ) => {
    if (depth > MAX_EXTRACTION_DEPTH || stack.has(currentPath)) return;
    if (instances.length > MAX_PRIMITIVE_INSTANCES) return;

    stack.add(currentPath);
    const lines = currentText.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('0')) continue;

      const tokens = line.split(/\s+/);
      const type = tokens[0];

      if (type === '1') {
        if (tokens.length < 15) continue;

        const transform = readLineNumbers(tokens, 2, 12);
        if (transform.length !== 12) continue;

        const fileName = tokens.slice(14).join(' ');
        const childPath = resolveLDrawPath(fileName, currentPath);
        if (!childPath) continue;

        const childText = files.get(childPath);
        if (!childText) continue;

        const localMatrix = new THREE.Matrix4().set(
          transform[3], transform[4], transform[5], transform[0],
          transform[6], transform[7], transform[8], transform[1],
          transform[9], transform[10], transform[11], transform[2],
          0, 0, 0, 1
        );

        const childMatrix = new THREE.Matrix4().multiplyMatrices(parentMatrix, localMatrix);
        const primitive = classifyPrimitive(fileName);

        if (primitive && collectConnectors) {
          instances.push({ matrix: childMatrix.clone(), primitive });
        }

        visit(childPath, childText, childMatrix, collectConnectors && !primitive, depth + 1, stack);
        continue;
      }

      if (type !== '2' && type !== '3' && type !== '4' && type !== '5') continue;

      const vertexCount = type === '2' ? 2 : type === '3' ? 3 : 4;
      const values = readLineNumbers(tokens, 2, vertexCount * 3);
      if (values.length !== vertexCount * 3) continue;

      for (let i = 0; i < vertexCount; i++) {
        const point = new THREE.Vector3(
          values[i * 3],
          values[i * 3 + 1],
          values[i * 3 + 2]
        ).applyMatrix4(parentMatrix);
        expandBounds(bounds, point);
      }
    }

    stack.delete(currentPath);
  };

  const rootPrimitive = classifyPrimitive(rootPath);
  visit(rootPath, rootText, new THREE.Matrix4(), !rootPrimitive, 0, new Set());

  return {
    instances,
    yMax: Number.isFinite(bounds.max.y) ? bounds.max.y : 0,
  };
}

function extractedConnectorFromPrimitive(
  instance: PrimitiveInstance,
  yMax: number,
  systemScale: LegoSystemScale,
  index: number
): PartConnector {
  const normalLDraw = new THREE.Vector3(0, -1, 0).transformDirection(instance.matrix);
  const normal = ldrawVectorToBlocchi(normalLDraw).normalize();

  let kind: ConnectorKind = instance.primitive;
  if (instance.primitive === 'stud') {
    const facesDown = normal.y < -0.5;
    if (systemScale === 'duplo') {
      kind = facesDown ? 'duplo_anti_stud' : 'duplo_stud';
    } else {
      kind = facesDown ? 'anti_stud' : 'stud';
    }
  } else if (instance.primitive === 'anti_stud' && systemScale === 'duplo') {
    kind = 'duplo_anti_stud';
  }

  const isSocket = kind === 'anti_stud' || kind === 'duplo_anti_stud';
  const localPrimitivePoint = isSocket
    ? new THREE.Vector3(0, -ANTI_STUD_DEPTH, 0)
    : new THREE.Vector3(0, 0, 0);
  const position = ldrawPointToBlocchi(
    localPrimitivePoint.applyMatrix4(instance.matrix),
    yMax
  );

  const axisLDraw =
    instance.primitive === 'hinge_socket' || instance.primitive === 'hinge_plug'
      ? new THREE.Vector3(1, 0, 0).transformDirection(instance.matrix)
      : normalLDraw;
  const axis = ldrawVectorToBlocchi(axisLDraw).normalize();

  return makeConnector(
    kind,
    roleForKind(kind),
    position,
    normal,
    axis,
    systemScale,
    'extracted',
    priorityForKind(kind),
    index,
    connectorRadius(kind),
    connectorDepth(kind),
    instance.primitive
  );
}

async function extractPartConnectors(part: LegoPartDefinition): Promise<PartConnector[]> {
  const preload = await preloadLDrawPart(part.id);
  const parsed = parsePrimitiveTree(preload.rootPath, preload.rootText, preload.files);
  const yMax = parsed.yMax || part.lduSize.y;
  const systemScale = detectSystemScale(part);

  return parsed.instances.map((instance, index) =>
    extractedConnectorFromPrimitive(instance, yMax, systemScale, index)
  );
}

function connectorDistanceLDU(a: PartConnector, b: PartConnector): number {
  return vec3(a.localPosition).distanceTo(vec3(b.localPosition));
}

function sameDirection(a: [number, number, number], b: [number, number, number], threshold: number): boolean {
  return vec3(a).normalize().dot(vec3(b).normalize()) > threshold;
}

function dedupeConnectors(connectors: PartConnector[]): PartConnector[] {
  const result: PartConnector[] = [];

  for (const connector of connectors) {
    const duplicateIndex = result.findIndex(
      (existing) =>
        existing.kind === connector.kind &&
        connectorDistanceLDU(existing, connector) < 1.5 &&
        sameDirection(existing.localNormal, connector.localNormal, 0.98)
    );

    if (duplicateIndex < 0) {
      result.push(connector);
      continue;
    }

    const existing = result[duplicateIndex];
    if (existing.source === 'inferred' && connector.source === 'extracted') {
      result[duplicateIndex] = connector;
    }
  }

  return result;
}

function mergeConnectors(
  extracted: PartConnector[],
  inferred: PartConnector[]
): PartConnector[] {
  const merged = [...extracted];
  const extractedKinds = new Set(extracted.map((connector) => connector.kind));

  for (const connector of inferred) {
    if (connector.kind === 'generic_surface') {
      merged.push(connector);
      continue;
    }

    if (
      extractedKinds.has(connector.kind) &&
      ['stud', 'anti_stud', 'duplo_stud', 'duplo_anti_stud', 'technic_hole', 'clip', 'hinge_socket', 'hinge_plug'].includes(
        connector.kind
      )
    ) {
      // A extração LDraw é autoritativa para conectores estruturais. A inferência
      // só preenche tipos ausentes (ex.: pinos/axles), evitando studs/furos falsos.
      continue;
    }

    merged.push(connector);
  }

  return dedupeConnectors(merged);
}

function surfaceGrid(nx: number, nz: number, pitch: number): Array<[number, number]> {
  const indices = (count: number): number[] => {
    if (count <= 1) return [0];
    if (count === 2) return [0, 1];
    return [0, Math.floor((count - 1) / 2), count - 1];
  };

  const xs = indices(nx);
  const zs = indices(nz);
  const positions: Array<[number, number]> = [];

  for (const ix of xs) {
    for (const iz of zs) {
      positions.push([
        (ix - (nx - 1) / 2) * pitch,
        (iz - (nz - 1) / 2) * pitch,
      ]);
    }
  }

  return positions;
}

function inferConnectors(part: LegoPartDefinition): PartConnector[] {
  if (part.isFlexible) return [];

  const scale = detectSystemScale(part);
  const isDuplo = scale === 'duplo';
  const pitch = isDuplo ? DUPLO_PITCH : SYSTEM_PITCH;
  const size = part.lduSize;
  const nx = Math.max(1, Math.round(size.x / pitch));
  const nz = Math.max(1, Math.round(size.z / pitch));
  const height = Math.max(4, size.y);
  const isTile = /tile|smooth/i.test(`${part.name} ${part.category}`);
  const isTechnic = /technic|beam|connector|ø4\.85|hole/i.test(`${part.name} ${part.category}`);
  const isPin = /\bpin\b/i.test(part.name);
  const isAxle = /\baxle\b/i.test(part.name);
  const isBar = /\bbar\b|\brod\b|antenna/i.test(part.name);
  const isBeam = /beam/i.test(`${part.name} ${part.category}`);

  const studKind: ConnectorKind = isDuplo ? 'duplo_stud' : 'stud';
  const antiKind: ConnectorKind = isDuplo ? 'duplo_anti_stud' : 'anti_stud';
  const connectors: PartConnector[] = [];
  let index = 0;

  const add = (
    kind: ConnectorKind,
    position: THREE.Vector3,
    normal: THREE.Vector3,
    axis: THREE.Vector3 = normal,
    priority: number = priorityForKind(kind)
  ) => {
    connectors.push(
      makeConnector(
        kind,
        roleForKind(kind),
        position,
        normal,
        axis,
        scale,
        'inferred',
        priority,
        index++,
        connectorRadius(kind),
        connectorDepth(kind)
      )
    );
  };

  if (part.hasStuds && !isPin && !isAxle && !isBar) {
    for (let ix = 0; ix < nx; ix++) {
      for (let iz = 0; iz < nz; iz++) {
        const x = (ix - (nx - 1) / 2) * pitch;
        const z = (iz - (nz - 1) / 2) * pitch;
        add(
          studKind,
          new THREE.Vector3(x, height, z),
          new THREE.Vector3(0, 1, 0)
        );
      }
    }
  }

  const shouldInferAntiStuds =
    !isTile &&
    !isPin &&
    !isAxle &&
    !isBar &&
    (part.hasStuds || isTechnic || /brick|plate|baseplate/i.test(`${part.name} ${part.category}`));

  if (shouldInferAntiStuds) {
    const positions: Array<[number, number]> = [];
    if (nx >= 2 && nz >= 2) {
      for (let ix = 0; ix < nx - 1; ix++) {
        for (let iz = 0; iz < nz - 1; iz++) {
          positions.push([
            (ix - (nx - 2) / 2) * pitch,
            (iz - (nz - 2) / 2) * pitch,
          ]);
        }
      }
    } else if (nx === 1 && nz >= 2) {
      for (let iz = 0; iz < nz - 1; iz++) {
        positions.push([0, (iz - (nz - 2) / 2) * pitch]);
      }
    } else if (nz === 1 && nx >= 2) {
      for (let ix = 0; ix < nx - 1; ix++) {
        positions.push([(ix - (nx - 2) / 2) * pitch, 0]);
      }
    } else {
      positions.push([0, 0]);
    }

    for (const [x, z] of positions) {
      add(
        antiKind,
        new THREE.Vector3(x, 0, z),
        new THREE.Vector3(0, -1, 0)
      );
    }
  }

  if (!isPin && !isAxle && !isBar) {
    for (const [x, z] of surfaceGrid(nx, nz, pitch)) {
      add(
        'generic_surface',
        new THREE.Vector3(x, height, z),
        new THREE.Vector3(0, 1, 0),
        undefined,
        9
      );
      add(
        'generic_surface',
        new THREE.Vector3(x, 0, z),
        new THREE.Vector3(0, -1, 0),
        undefined,
        9
      );
    }
  }

  if (isTechnic && !isPin && !isAxle && !isBar) {
    const longAxis = size.x >= size.z ? 'x' : 'z';
    const longLength = longAxis === 'x' ? size.x : size.z;
    const shortLength = longAxis === 'x' ? size.z : size.x;
    const stations = isBeam
      ? Math.max(1, Math.round(longLength / pitch))
      : Math.max(1, Math.round(longLength / pitch) - 1);

    for (let i = 0; i < stations; i++) {
      const station = (i - (stations - 1) / 2) * pitch;
      if (longAxis === 'x') {
        for (const sign of [-1, 1]) {
          add(
            'technic_hole',
            new THREE.Vector3(station, height / 2, (sign * shortLength) / 2),
            new THREE.Vector3(0, 0, sign)
          );
        }
      } else {
        for (const sign of [-1, 1]) {
          add(
            'technic_hole',
            new THREE.Vector3((sign * shortLength) / 2, height / 2, station),
            new THREE.Vector3(sign, 0, 0)
          );
        }
      }
    }
  }

  if (isPin || isAxle || isBar) {
    const kind: ConnectorKind = isPin ? 'technic_pin' : isAxle ? 'axle' : 'bar';
    const dimensions: Array<[number, number, number]> = [
      [size.x, 1, 0],
      [size.y, 0, 1],
      [size.z, 0, 0],
    ];
    dimensions.sort((a, b) => b[0] - a[0]);
    const [length, axisX, axisY] = dimensions[0];
    const axis = new THREE.Vector3(axisX, axisY, 0);
    if (axis.lengthSq() < 1e-6) axis.set(0, 0, 1);

    for (const sign of [-1, 1]) {
      const outward = axis.clone().multiplyScalar(sign);
      const position = outward.clone().multiplyScalar(length / 2);
      add(kind, position, outward, outward);
    }
  }

  if (part.id === '3937') {
    for (const sign of [-1, 1]) {
      add(
        'hinge_socket',
        new THREE.Vector3(sign * 20, 14, 0),
        new THREE.Vector3(sign, 0, 0)
      );
    }
  }

  if (part.id === '3938') {
    for (const sign of [-1, 1]) {
      add(
        'hinge_plug',
        new THREE.Vector3(sign * 20, 14, 0),
        new THREE.Vector3(sign, 0, 0)
      );
    }
  }

  return dedupeConnectors(connectors);
}

function getCachedConnectors(part: LegoPartDefinition): PartConnector[] {
  const key = partKey(part.id);
  const signature = partSignature(part);
  const cached = connectorCache.get(key);

  if (cached && cached.signature === signature) {
    return cached.connectors;
  }

  if (cached?.extracted) {
    const connectors = mergeConnectors(cached.extracted, inferConnectors(part));
    connectorCache.set(key, { signature, connectors, extracted: cached.extracted });
    return connectors;
  }

  const connectors = inferConnectors(part);
  connectorCache.set(key, { signature, connectors, extracted: null });
  return connectors;
}

export function getPartConnectors(
  partId: string,
  part: LegoPartDefinition = getPartDefinitionOrFallback(partId)
): PartConnector[] {
  return getCachedConnectors(part);
}

export async function ensurePartConnectors(partId: string): Promise<void> {
  const key = partKey(partId);
  if (failedExtractions.has(key)) return;

  const part = getPartDefinitionOrFallback(partId);
  const signature = partSignature(part);
  const cached = connectorCache.get(key);

  if (cached?.extracted && cached.signature === signature) return;

  const pending = extractionPromises.get(key);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const extracted = await extractPartConnectors(part);
      const currentPart = getPartDefinitionOrFallback(partId);
      const currentSignature = partSignature(currentPart);
      const connectors = mergeConnectors(extracted, inferConnectors(currentPart));
      connectorCache.set(key, {
        signature: currentSignature,
        connectors,
        extracted,
      });
    } catch (error) {
      failedExtractions.add(key);
      console.warn(
        `[Blocchi 3D] Não foi possível extrair conectores LDraw da peça "${partId}". ` +
          'O snap usará conectores inferidos pelas dimensões da peça.',
        error
      );
    } finally {
      extractionPromises.delete(key);
    }
  })();

  extractionPromises.set(key, promise);
  return promise;
}

export async function ensurePartConnectorsForBricks(bricks: PlacedBrick[]): Promise<void> {
  const partIds = new Set(bricks.map((brick) => brick.partId));
  await Promise.all([...partIds].map((partId) => ensurePartConnectors(partId)));
}

const COMPATIBILITY: Record<ConnectorKind, ConnectorKind[]> = {
  stud: ['anti_stud', 'technic_hole', 'generic_surface'],
  anti_stud: ['stud', 'generic_surface'],
  duplo_stud: ['duplo_anti_stud', 'generic_surface'],
  duplo_anti_stud: ['duplo_stud', 'generic_surface'],
  technic_hole: ['stud', 'technic_pin', 'axle', 'bar'],
  technic_pin: ['technic_hole'],
  axle: ['technic_hole'],
  bar: ['clip', 'technic_hole'],
  clip: ['bar'],
  hinge_socket: ['hinge_plug'],
  hinge_plug: ['hinge_socket'],
  generic_surface: [
    'stud',
    'anti_stud',
    'duplo_stud',
    'duplo_anti_stud',
    'generic_surface',
  ],
};

function areCompatible(source: PartConnector, target: PartConnector): boolean {
  if (source.systemScale !== target.systemScale) return false;
  return COMPATIBILITY[source.kind].includes(target.kind);
}

function isHingePair(source: PartConnector, target: PartConnector): boolean {
  return (
    (source.kind === 'hinge_plug' && target.kind === 'hinge_socket') ||
    (source.kind === 'hinge_socket' && target.kind === 'hinge_plug')
  );
}

function shouldSpin(kind: ConnectorKind): boolean {
  return kind !== 'hinge_socket' && kind !== 'hinge_plug';
}

function connectorWorld(
  connector: PartConnector,
  rotation: THREE.Quaternion,
  position: THREE.Vector3
): { position: THREE.Vector3; normal: THREE.Vector3; axis: THREE.Vector3 } {
  const localPosition = vec3(connector.localPosition).multiplyScalar(LDU_SCALE);
  return {
    position: localPosition.applyQuaternion(rotation).add(position),
    normal: vec3(connector.localNormal).applyQuaternion(rotation).normalize(),
    axis: vec3(connector.localAxis).applyQuaternion(rotation).normalize(),
  };
}

function supportSnap(
  options: SnapSearchOptions,
  tentativePosition: THREE.Vector3,
  currentRotation: THREE.Euler
): SnapResult | null {
  const allowSupport = options.allowSupport !== false;
  const exclude = new Set(options.excludeBrickIds ?? []);
  const groundY = options.groundY ?? 0;
  const supportDistance = (options.supportDistanceLDU ?? 24) * LDU_SCALE;
  let bestBrickId: string | null = null;
  let bestTopY = -Infinity;

  const evaluateBrick = (brick: PlacedBrick) => {
    if (exclude.has(brick.instanceId)) return;
    const targetPart = getPartDefinitionOrFallback(brick.partId);
    const topY = brick.position[1] + targetPart.lduSize.y * LDU_SCALE;
    const halfX = (targetPart.lduSize.x * LDU_SCALE) / 2 + 0.3;
    const halfZ = (targetPart.lduSize.z * LDU_SCALE) / 2 + 0.3;

    if (
      Math.abs(tentativePosition.x - brick.position[0]) <= halfX &&
      Math.abs(tentativePosition.z - brick.position[2]) <= halfZ &&
      Math.abs(tentativePosition.y - topY) <= supportDistance &&
      topY <= tentativePosition.y + 0.5 &&
      topY > bestTopY
    ) {
      bestBrickId = brick.instanceId;
      bestTopY = topY;
    }
  };

  if (allowSupport) {
    if (options.supportBrickId) {
      const hinted = options.bricks.find((brick) => brick.instanceId === options.supportBrickId);
      if (hinted) evaluateBrick(hinted);
    } else {
      for (const brick of options.bricks) evaluateBrick(brick);
    }
  }

  if (bestBrickId) {
    const snappedPosition = new THREE.Vector3(
      Math.round(tentativePosition.x / HALF_STUD) * HALF_STUD,
      bestTopY,
      Math.round(tentativePosition.z / HALF_STUD) * HALF_STUD
    );

    return {
      kind: 'support',
      position: snappedPosition,
      rotation: currentRotation.clone(),
      distanceLDU: tentativePosition.distanceTo(snappedPosition) / LDU_SCALE,
      targetBrickId: bestBrickId,
      targetWorldPosition: snappedPosition.clone(),
      targetWorldNormal: new THREE.Vector3(0, 1, 0),
    };
  }

  if (options.allowGround === false) return null;

  const groundPosition = new THREE.Vector3(
    Math.round(tentativePosition.x / HALF_STUD) * HALF_STUD,
    groundY,
    Math.round(tentativePosition.z / HALF_STUD) * HALF_STUD
  );

  return {
    kind: 'ground',
    position: groundPosition,
    rotation: currentRotation.clone(),
    distanceLDU: tentativePosition.distanceTo(groundPosition) / LDU_SCALE,
    targetWorldPosition: groundPosition.clone(),
    targetWorldNormal: new THREE.Vector3(0, 1, 0),
  };
}

export function findBestSnap(options: SnapSearchOptions): SnapResult | null {
  const toleranceLDU = options.toleranceLDU ?? 24;
  const part = getPartDefinitionOrFallback(options.partId);
  const sourceConnectors = getPartConnectors(options.partId, part);
  const currentRotation = new THREE.Euler(...options.rotation);
  const currentQuaternion = new THREE.Quaternion().setFromEuler(currentRotation);
  const tentativePosition = new THREE.Vector3(...options.position);
  const exclude = new Set(options.excludeBrickIds ?? []);

  if (sourceConnectors.length === 0) {
    return supportSnap(options, tentativePosition, currentRotation);
  }

  const sourceWorlds = sourceConnectors.map((connector) => ({
    connector,
    world: connectorWorld(connector, currentQuaternion, tentativePosition),
  }));
  const searchRadiusLDU = Math.max(toleranceLDU, 24) + 20;
  const searchRadius = searchRadiusLDU * LDU_SCALE;
  const sourceExtent =
    Math.max(part.lduSize.x, part.lduSize.y, part.lduSize.z) * LDU_SCALE;

  let best: { cost: number; result: SnapResult } | null = null;

  for (const targetBrick of options.bricks) {
    if (exclude.has(targetBrick.instanceId)) continue;

    const targetPart = getPartDefinitionOrFallback(targetBrick.partId);
    const targetConnectors = getPartConnectors(targetBrick.partId, targetPart);
    if (targetConnectors.length === 0) continue;

    const targetPosition = new THREE.Vector3(...targetBrick.position);
    const targetExtent =
      Math.max(targetPart.lduSize.x, targetPart.lduSize.y, targetPart.lduSize.z) * LDU_SCALE;
    if (tentativePosition.distanceTo(targetPosition) > sourceExtent + targetExtent + searchRadius + 1) {
      continue;
    }

    const targetQuaternion = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(...targetBrick.rotation)
    );

    for (const targetConnector of targetConnectors) {
      const targetWorld = connectorWorld(targetConnector, targetQuaternion, targetPosition);

      for (const source of sourceWorlds) {
        if (!areCompatible(source.connector, targetConnector)) continue;

        const connectorDistanceLDU =
          source.world.position.distanceTo(targetWorld.position) / LDU_SCALE;
        if (connectorDistanceLDU > searchRadiusLDU) continue;

        const hinge = isHingePair(source.connector, targetConnector);
        const desiredAxis = hinge
          ? targetWorld.axis.clone()
          : targetWorld.normal.clone().negate();

        if (desiredAxis.lengthSq() < 1e-6) continue;
        desiredAxis.normalize();

        const align = new THREE.Quaternion().setFromUnitVectors(
          source.world.axis,
          desiredAxis
        );
        const baseRotation = align.clone().multiply(currentQuaternion);
        const spinSteps = shouldSpin(source.connector.kind) ? 4 : 1;
        const localPosition = vec3(source.connector.localPosition).multiplyScalar(LDU_SCALE);

        for (let step = 0; step < spinSteps; step++) {
          const spin = new THREE.Quaternion().setFromAxisAngle(
            desiredAxis,
            (Math.PI / 2) * step
          );
          const finalRotation = spin.clone().multiply(baseRotation);
          const snappedPosition = targetWorld.position
            .clone()
            .sub(localPosition.clone().applyQuaternion(finalRotation));
          const cursorDistanceLDU = snappedPosition.distanceTo(tentativePosition) / LDU_SCALE;

          if (cursorDistanceLDU > searchRadiusLDU) continue;

          const rotationPenalty = currentQuaternion.angleTo(finalRotation) * 6;
          const priorityCost =
            (source.connector.priority + targetConnector.priority) * 0.75;
          const cost =
            cursorDistanceLDU +
            connectorDistanceLDU * 0.35 +
            rotationPenalty +
            priorityCost;

          if (best && cost >= best.cost) continue;

          best = {
            cost,
            result: {
              kind: 'connector',
              position: snappedPosition,
              rotation: new THREE.Euler().setFromQuaternion(finalRotation, 'XYZ'),
              distanceLDU: connectorDistanceLDU,
              targetBrickId: targetBrick.instanceId,
              sourceConnector: source.connector,
              targetConnector,
              targetWorldPosition: targetWorld.position.clone(),
              targetWorldNormal: targetWorld.normal.clone(),
            },
          };
        }
      }
    }
  }

  if (best) return best.result;
  return supportSnap(options, tentativePosition, currentRotation);
}

export function getConnectorColor(kind: ConnectorKind): number {
  switch (kind) {
    case 'stud':
    case 'duplo_stud':
      return 0xf59e0b;
    case 'anti_stud':
    case 'duplo_anti_stud':
      return 0x38bdf8;
    case 'technic_hole':
    case 'technic_pin':
    case 'axle':
      return 0xa78bfa;
    case 'bar':
    case 'clip':
      return 0x34d399;
    case 'hinge_socket':
    case 'hinge_plug':
      return 0xf472b6;
    default:
      return 0xe4e4e7;
  }
}
