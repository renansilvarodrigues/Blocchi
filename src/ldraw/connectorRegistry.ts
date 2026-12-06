import * as THREE from 'three';
import type {
  ConnectorJoint,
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

export const SYSTEM_PITCH = 20;
export const DUPLO_PITCH = 40;
export const PLATE_HEIGHT_LDU = 8;
export const BRICK_HEIGHT_LDU = 24;
export const BASEPLATE_HEIGHT_LDU = 3.25;
export const STUD_DIAMETER_LDU = 12;
export const STUD_HEIGHT_LDU = 4.25;
export const HOLLOW_STUD_BORE_LDU = 8;
export const TECHNIC_HOLE_DIAMETER_LDU = 12;
export const TECHNIC_HOLE_CENTER_LDU = 14;
export const BAR_DIAMETER_LDU = 8;
export const WHEEL_PIN_DIAMETER_LDU = 5;
export const ANTI_STUD_DEPTH = 20;
export const MAX_EXTRACTION_DEPTH = 32;
export const MAX_PRIMITIVE_INSTANCES = 24000;
export const SNAP_TOLERANCE_SYSTEM_LDU = 10;
export const SNAP_TOLERANCE_DUPLO_LDU = 14;

type PrimitiveClass =
  | 'stud'
  | 'hollow_stud'
  | 'anti_stud'
  | 'technic_hole'
  | 'technic_pin'
  | 'axle'
  | 'axle_hole'
  | 'clip'
  | 'hinge_socket'
  | 'hinge_plug'
  | 'ball'
  | 'ball_socket'
  | 'wheel_pin'
  | 'wheel_hole'
  | 'duplo_stud'
  | 'duplo_anti_stud'
  | 'duplo_anti_stud_tube'
  | 'duplo_train_pin'
  | 'duplo_train_socket';

interface BoundsLDU {
  min: THREE.Vector3;
  max: THREE.Vector3;
}

interface PrimitiveInstance {
  matrix: THREE.Matrix4;
  primitive: PrimitiveClass;
  path: string;
}

interface CylinderInstance {
  matrix: THREE.Matrix4;
  path: string;
  base: string;
  full: boolean;
}

interface ParsedPrimitiveTree {
  instances: PrimitiveInstance[];
  cylinders: CylinderInstance[];
  yMax: number;
  bounds: BoundsLDU | null;
}

interface ConnectorCacheEntry {
  signature: string;
  connectors: PartConnector[];
  extracted: PartConnector[] | null;
}

export interface ConnectorAnchor {
  brickId: string;
  connector: PartConnector;
  worldPosition: THREE.Vector3;
  worldNormal: THREE.Vector3;
  worldAxis: THREE.Vector3;
}

export interface PairCompatibility {
  compatible: boolean;
  hybrid: boolean;
  seatOffsetLDU: number;
  joint: ConnectorJoint;
}

export interface ConnectorTarget extends ConnectorAnchor {
  targetBrick: PlacedBrick;
  compatibility: PairCompatibility;
}

export interface ConnectorAlignment {
  position: THREE.Vector3;
  rotation: THREE.Euler;
  seatOffsetLDU: number;
  hybrid: boolean;
  joint: ConnectorJoint;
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
  seatOffsetLDU?: number;
  hybrid?: boolean;
  joint?: ConnectorJoint;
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

export function detectSystemScale(part: LegoPartDefinition): LegoSystemScale {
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

export function getConnectorJointClass(kind: ConnectorKind): ConnectorJoint {
  switch (kind) {
    case 'bar':
    case 'clip':
    case 'bar_hole':
    case 'minifig_hand_grip':
    case 'axle':
    case 'axle_hole':
      return 'cylindrical';
    case 'technic_hole':
    case 'technic_pin':
      return 'frontal';
    case 'towball':
    case 'towball_socket':
    case 'large_ball':
    case 'large_ball_socket':
      return 'spherical';
    case 'hinge_socket':
    case 'hinge_plug':
      return 'hinge';
    case 'generic_surface':
      return 'surface';
    default:
      return 'frontal';
  }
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
  primitive?: string,
  slideLengthLDU?: number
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
    seatOffsetLDU: 0,
    slideLengthLDU,
    joint: getConnectorJointClass(kind),
    primitive,
  };
}

function roleForKind(kind: ConnectorKind): ConnectorRole {
  switch (kind) {
    case 'stud':
    case 'duplo_stud':
    case 'duplo_train_pin':
    case 'technic_pin':
    case 'axle':
    case 'bar':
    case 'wheel_pin':
    case 'hinge_plug':
    case 'minifig_neck_plug':
    case 'minifig_arm_plug':
    case 'minifig_hand_plug':
    case 'minifig_hip_plug':
    case 'minifig_hip_pin':
    case 'towball':
    case 'large_ball':
      return 'plug';
    case 'generic_surface':
      return 'surface';
    default:
      return 'socket';
  }
}

function priorityForKind(kind: ConnectorKind): number {
  if (kind === 'stud' || kind === 'anti_stud' || kind === 'duplo_stud' || kind === 'duplo_anti_stud') return 1;
  if (kind === 'duplo_train_pin' || kind === 'duplo_train_socket') return 2;
  if (kind.startsWith('minifig_')) return 2;
  if (kind === 'hinge_socket' || kind === 'hinge_plug') return 2;
  if (kind === 'technic_hole' || kind === 'technic_pin' || kind === 'axle' || kind === 'axle_hole') return 3;
  if (kind === 'bar' || kind === 'bar_hole' || kind === 'clip' || kind === 'minifig_hand_grip') return 4;
  if (kind === 'towball' || kind === 'towball_socket' || kind === 'large_ball' || kind === 'large_ball_socket') return 4;
  if (kind === 'wheel_pin' || kind === 'wheel_hole') return 5;
  return 8;
}

function connectorRadius(kind: ConnectorKind): number | undefined {
  switch (kind) {
    case 'stud':
      return STUD_DIAMETER_LDU / 2;
    case 'anti_stud':
      return 8;
    case 'duplo_stud':
      return 12;
    case 'duplo_anti_stud':
      return 16;
    case 'duplo_train_pin':
    case 'duplo_train_socket':
      return 8.5;
    case 'technic_hole':
      return TECHNIC_HOLE_DIAMETER_LDU / 2;
    case 'axle_hole':
      return 6;
    case 'technic_pin':
    case 'axle':
      return 4;
    case 'bar':
    case 'bar_hole':
    case 'clip':
    case 'minifig_hand_grip':
      return BAR_DIAMETER_LDU / 2;
    case 'wheel_pin':
    case 'wheel_hole':
      return WHEEL_PIN_DIAMETER_LDU / 2;
    case 'towball':
    case 'towball_socket':
      return 8;
    case 'large_ball':
    case 'large_ball_socket':
      return 12.75;
    default:
      return undefined;
  }
}

function connectorDepth(kind: ConnectorKind): number | undefined {
  switch (kind) {
    case 'stud':
    case 'duplo_stud':
      return STUD_HEIGHT_LDU;
    case 'anti_stud':
    case 'duplo_anti_stud':
      return ANTI_STUD_DEPTH;
    case 'duplo_train_pin':
      return 11;
    case 'duplo_train_socket':
      return 24;
    case 'technic_hole':
      return 10;
    case 'axle_hole':
      return 4;
    case 'technic_pin':
    case 'axle':
      return 24;
    case 'bar':
    case 'bar_hole':
    case 'clip':
    case 'minifig_hand_grip':
      return BAR_DIAMETER_LDU;
    case 'wheel_pin':
    case 'wheel_hole':
      return 6;
    default:
      return undefined;
  }
}

function primitiveBaseName(fileName: string): string {
  return (
    fileName
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.replace(/\.dat$/i, '')
      .toLowerCase() ?? ''
  );
}

function isCylinderPrimitive(fileName: string): boolean {
  const base = primitiveBaseName(fileName);
  return (
    /^(1-4|2-4|3-4|4-4|5-8|5-16|6-8|8-8)cyl/.test(base) ||
    base === '4-4cyl1sph2'
  );
}

function isFullCylinderPrimitive(base: string): boolean {
  return (
    base.startsWith('4-4cyli') ||
    base.startsWith('4-4cylo') ||
    base.startsWith('4-4cylc')
  );
}

function isSuppressedPrimitive(fileName: string): boolean {
  const base = primitiveBaseName(fileName);
  if (!base) return false;

  if (base === 'stud4' || base.startsWith('stud4') || /(^|-)stud4/.test(base)) {
    return true;
  }
  if (
    /^stud3a?$/.test(base) ||
    base.startsWith('stud12') ||
    base.startsWith('stud16') ||
    base === 'stud18a' ||
    base.startsWith('stud21') ||
    base.startsWith('stud22') ||
    base.startsWith('stud23')
  ) {
    return true;
  }
  if (base === 'stud11' || base === 'stud27' || base === 'stud27a') {
    return true;
  }
  return /^stud8/.test(base);
}

function classifyPrimitive(fileName: string): PrimitiveClass | null {
  const base = primitiveBaseName(fileName);
  if (!base) return null;

  // Underside tubes (stud4/stud3/stud8/stud11/stud27) are NOT anti-studs.
  // They are centered on tube positions (half-pitch offsets) and must never
  // become primary anti-stud connectors. The anti-stud grid is inferred from
  // the part footprint instead (see inferConnectors).
  if (isSuppressedPrimitive(fileName)) return null;
  if (base === 'duplopin') return 'duplo_train_pin';
  if (base === 'duplohol') return 'duplo_train_socket';
  if (base === 'dsnappin') return 'duplo_stud';
  if (/^stud(7|20)/.test(base)) return 'duplo_stud';
  if (base.startsWith('stud2') || base === 'stud15') return 'hollow_stud';
  if (base.startsWith('stud')) return 'stud';
  if (base.startsWith('peghole')) return 'technic_hole';
  if (base === 'axlehole' || base === 'axlehol4' || base === 'axlehol5') {
    return 'axle_hole';
  }
  if (
    base === 'axle' ||
    base === 'axles' ||
    base === 'axlec' ||
    base === 'axleend20' ||
    base === 'axlehol8'
  ) {
    return 'axle';
  }
  if (/^(connect|confric(?!rib))/.test(base)) return 'technic_pin';
  if (base.startsWith('clip')) return 'clip';
  if (
    base.startsWith('dhingesocket') ||
    base.startsWith('ddoorhinge') ||
    base.startsWith('dtruncdoorhinge')
  ) {
    return 'hinge_socket';
  }
  if (base.startsWith('dhingepin') || base.startsWith('ddoorhingepin')) return 'hinge_plug';
  if (base.startsWith('joint8socket')) return 'ball_socket';
  if (base === 'joint8ball' || base === '8-8sphe' || base === '4-4sphe' || base.endsWith('-8sphe')) {
    return 'ball';
  }
  if (base.startsWith('wpinhol')) return 'wheel_hole';
  if (base.startsWith('wpin')) return 'wheel_pin';
  return null;
}

function isDuploStudPrimitive(fileName: string): boolean {
  return /^stud(7|8|20)/.test(primitiveBaseName(fileName));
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

function expandBounds(bounds: BoundsLDU, point: THREE.Vector3): void {
  bounds.min.min(point);
  bounds.max.max(point);
}

function transformBounds(bounds: BoundsLDU, matrix: THREE.Matrix4, target: BoundsLDU): void {
  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        const point = new THREE.Vector3(
          ix === 0 ? bounds.min.x : bounds.max.x,
          iy === 0 ? bounds.min.y : bounds.max.y,
          iz === 0 ? bounds.min.z : bounds.max.z
        ).applyMatrix4(matrix);
        expandBounds(target, point);
      }
    }
  }
}

const primitiveBoundsCache = new Map<string, BoundsLDU | null>();

function getPrimitiveBounds(
  path: string,
  files: Map<string, string>,
  depth: number = 0,
  stack: Set<string> = new Set()
): BoundsLDU | null {
  if (primitiveBoundsCache.has(path)) {
    return primitiveBoundsCache.get(path) ?? null;
  }
  if (depth > MAX_EXTRACTION_DEPTH || stack.has(path)) return null;

  const text = files.get(path);
  if (!text) {
    primitiveBoundsCache.set(path, null);
    return null;
  }

  stack.add(path);
  const bounds: BoundsLDU = {
    min: new THREE.Vector3(Infinity, Infinity, Infinity),
    max: new THREE.Vector3(-Infinity, -Infinity, -Infinity),
  };
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('0')) continue;
    const tokens = line.split(/\s+/);
    const type = tokens[0];

    if (type === '1') {
      if (tokens.length < 15) continue;
      const transform = readLineNumbers(tokens, 2, 12);
      if (transform.length !== 12) continue;
      const childPath = resolveLDrawPath(tokens.slice(14).join(' '), path);
      if (!childPath) continue;
      const childBounds = getPrimitiveBounds(childPath, files, depth + 1, stack);
      if (!childBounds) continue;
      const localMatrix = new THREE.Matrix4().set(
        transform[3], transform[4], transform[5], transform[0],
        transform[6], transform[7], transform[8], transform[1],
        transform[9], transform[10], transform[11], transform[2],
        0, 0, 0, 1
      );
      transformBounds(childBounds, localMatrix, bounds);
      continue;
    }

    if (type !== '2' && type !== '3' && type !== '4' && type !== '5') continue;
    const vertexCount = type === '2' ? 2 : type === '3' ? 3 : 4;
    const values = readLineNumbers(tokens, 2, vertexCount * 3);
    if (values.length !== vertexCount * 3) continue;
    for (let i = 0; i < vertexCount; i++) {
      expandBounds(
        bounds,
        new THREE.Vector3(values[i * 3], values[i * 3 + 1], values[i * 3 + 2])
      );
    }
  }

  stack.delete(path);
  const result = Number.isFinite(bounds.min.x) ? bounds : null;
  primitiveBoundsCache.set(path, result);
  return result;
}

function parsePrimitiveTree(
  rootPath: string,
  rootText: string,
  files: Map<string, string>
): ParsedPrimitiveTree {
  const instances: PrimitiveInstance[] = [];
  const cylinders: CylinderInstance[] = [];
  const bounds: BoundsLDU = {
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
        const childBase = primitiveBaseName(fileName);

        if (isSuppressedPrimitive(fileName)) continue;

        if (isCylinderPrimitive(fileName)) {
          const cylinderBounds = getPrimitiveBounds(childPath, files);
          if (cylinderBounds) {
            transformBounds(cylinderBounds, childMatrix, bounds);
          }
          if (collectConnectors) {
            cylinders.push({
              matrix: childMatrix.clone(),
              path: childPath,
              base: childBase,
              full: isFullCylinderPrimitive(childBase),
            });
          }
          continue;
        }

        const primitive = classifyPrimitive(fileName);

        if (primitive) {
          const primitiveBounds = getPrimitiveBounds(childPath, files);
          if (primitiveBounds) {
            transformBounds(primitiveBounds, childMatrix, bounds);
          }
          if (collectConnectors) {
            instances.push({ matrix: childMatrix.clone(), primitive, path: childPath });
          }
          continue;
        }

        visit(childPath, childText, childMatrix, collectConnectors, depth + 1, stack);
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
  if (rootPrimitive) {
    const rootBounds = getPrimitiveBounds(rootPath, files);
    if (rootBounds) transformBounds(rootBounds, new THREE.Matrix4(), bounds);
    instances.push({ matrix: new THREE.Matrix4(), primitive: rootPrimitive, path: rootPath });
  } else if (isCylinderPrimitive(rootPath)) {
    const rootBounds = getPrimitiveBounds(rootPath, files);
    if (rootBounds) transformBounds(rootBounds, new THREE.Matrix4(), bounds);
    const rootBase = primitiveBaseName(rootPath);
    cylinders.push({
      matrix: new THREE.Matrix4(),
      path: rootPath,
      base: rootBase,
      full: isFullCylinderPrimitive(rootBase),
    });
  } else if (!isSuppressedPrimitive(rootPath)) {
    visit(rootPath, rootText, new THREE.Matrix4(), true, 0, new Set());
  }

  const hasBounds = Number.isFinite(bounds.min.x) && Number.isFinite(bounds.max.x);
  return {
    instances,
    cylinders,
    yMax: Number.isFinite(bounds.max.y) ? bounds.max.y : 0,
    bounds: hasBounds
      ? { min: bounds.min.clone(), max: bounds.max.clone() }
      : null,
  };
}

function ldrawBoundsToBlocchi(bounds: BoundsLDU, yMax: number): BoundsLDU {
  return {
    min: new THREE.Vector3(bounds.min.x, yMax - bounds.max.y, -bounds.max.z),
    max: new THREE.Vector3(bounds.max.x, yMax - bounds.min.y, -bounds.min.z),
  };
}

function isAtPartSurface(
  position: THREE.Vector3,
  normal: THREE.Vector3,
  bounds: BoundsLDU,
  tolerance: number = 5
): boolean {
  const absolute = new THREE.Vector3(Math.abs(normal.x), Math.abs(normal.y), Math.abs(normal.z));
  let axis: 'x' | 'y' | 'z' = 'y';
  if (absolute.x >= absolute.y && absolute.x >= absolute.z) axis = 'x';
  else if (absolute.z >= absolute.y && absolute.z >= absolute.x) axis = 'z';

  const coordinate = position[axis];
  return (
    Math.abs(coordinate - bounds.min[axis]) <= tolerance ||
    Math.abs(coordinate - bounds.max[axis]) <= tolerance
  );
}

function isSurfaceConnector(kind: ConnectorKind): boolean {
  return (
    kind === 'stud' ||
    kind === 'anti_stud' ||
    kind === 'duplo_stud' ||
    kind === 'duplo_anti_stud' ||
    kind === 'technic_hole' ||
    kind === 'axle_hole'
  );
}

function isBallPart(part: LegoPartDefinition): boolean {
  return /ball|joint|tow|socket|creature|animal|droid/i.test(`${part.name} ${part.category}`);
}

function isWheelPart(part: LegoPartDefinition): boolean {
  return /wheel|rim|tyre|tire|hub|axle/i.test(`${part.name} ${part.category}`);
}

function hingePrimitiveLocalPosition(base: string): THREE.Vector3 {
  if (base.startsWith('dhingesocket')) return new THREE.Vector3(24.1, 0, 0);
  if (base.startsWith('dhingepin')) return new THREE.Vector3(20, 0, 0);
  return new THREE.Vector3();
}

function ballSocketLocalPositions(base: string): THREE.Vector3[] {
  if (base === 'joint8socket1') return [new THREE.Vector3(0, 0, 9)];
  if (base === 'joint8socket2') return [new THREE.Vector3(0, 10, 0), new THREE.Vector3(0, -10, 0)];
  if (base === 'joint8socket3') return [new THREE.Vector3(0, 7.75, 0), new THREE.Vector3(0, -7.75, 0)];
  return [new THREE.Vector3()];
}

function extractedConnectorsFromPrimitive(
  instance: PrimitiveInstance,
  part: LegoPartDefinition,
  yMax: number,
  systemScale: LegoSystemScale,
  partBounds: BoundsLDU | null,
  files: Map<string, string>,
  startIndex: number
): PartConnector[] {
  const base = primitiveBaseName(instance.path);
  const metrics = getPrimitiveBounds(instance.path, files);
  const primitiveCenter = metrics
    ? new THREE.Vector3().addVectors(metrics.min, metrics.max).multiplyScalar(0.5)
    : new THREE.Vector3();
  const localYAxis = new THREE.Vector3(0, 1, 0).transformDirection(instance.matrix).normalize();
  const localNegativeYAxis = new THREE.Vector3(0, -1, 0)
    .transformDirection(instance.matrix)
    .normalize();

  const connectors: PartConnector[] = [];
  let index = startIndex;

  const add = (
    kind: ConnectorKind,
    localPositionLDraw: THREE.Vector3,
    normalLDraw: THREE.Vector3,
    axisLDraw: THREE.Vector3,
    radius?: number,
    depth?: number,
    slideLength?: number
  ) => {
    const position = ldrawPointToBlocchi(
      localPositionLDraw.clone().applyMatrix4(instance.matrix),
      yMax
    );
    const normal = ldrawVectorToBlocchi(normalLDraw.clone().transformDirection(instance.matrix)).normalize();
    const axis = ldrawVectorToBlocchi(axisLDraw.clone().transformDirection(instance.matrix)).normalize();

    const surfaceTolerance =
      kind === 'duplo_stud' || kind === 'duplo_anti_stud' ? 12 : 5;
    if (
      partBounds &&
      isSurfaceConnector(kind) &&
      !isAtPartSurface(position, normal, partBounds, surfaceTolerance)
    ) {
      return;
    }

    connectors.push(
      makeConnector(
        kind,
        roleForKind(kind),
        position,
        normal,
        axis,
        systemScale,
        'extracted',
        priorityForKind(kind),
        index++,
        radius ?? connectorRadius(kind),
        depth ?? connectorDepth(kind),
        instance.path,
        slideLength
      )
    );
  };

  switch (instance.primitive) {
    case 'stud': {
      add('stud', new THREE.Vector3(), new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0));
      break;
    }
    case 'hollow_stud': {
      const position = ldrawPointToBlocchi(
        new THREE.Vector3().applyMatrix4(instance.matrix),
        yMax
      );
      const normal = ldrawVectorToBlocchi(localNegativeYAxis).normalize();
      if (partBounds && !isAtPartSurface(position, normal, partBounds)) break;

      connectors.push(
        makeConnector(
          'stud',
          'plug',
          position,
          normal,
          normal,
          systemScale,
          'extracted',
          priorityForKind('stud'),
          index++,
          connectorRadius('stud'),
          STUD_HEIGHT_LDU,
          instance.path
        )
      );
      connectors.push(
        makeConnector(
          'bar_hole',
          'socket',
          position,
          normal,
          normal,
          systemScale,
          'extracted',
          priorityForKind('bar_hole'),
          index++,
          HOLLOW_STUD_BORE_LDU / 2,
          STUD_HEIGHT_LDU,
          instance.path,
          STUD_HEIGHT_LDU
        )
      );
      break;
    }
    case 'anti_stud': {
      if (base === 'stud3' || base === 'stud3a') {
        const normal = ldrawVectorToBlocchi(
          new THREE.Vector3(0, -1, 0).transformDirection(instance.matrix)
        ).normalize();

        if (normal.y > 0.5) {
          add('stud', new THREE.Vector3(), new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0));
          break;
        }

        if (normal.y < -0.5) {
          add(
            'anti_stud',
            new THREE.Vector3(0, -4, 0),
            new THREE.Vector3(0, -1, 0),
            new THREE.Vector3(0, -1, 0),
            8,
            ANTI_STUD_DEPTH
          );
          break;
        }

        const originPosition = ldrawPointToBlocchi(
          new THREE.Vector3().applyMatrix4(instance.matrix),
          yMax
        );
        const openingPosition = ldrawPointToBlocchi(
          new THREE.Vector3(0, -4, 0).applyMatrix4(instance.matrix),
          yMax
        );
        const originAtSurface =
          !partBounds || isAtPartSurface(originPosition, normal, partBounds);
        const openingAtSurface =
          !partBounds || isAtPartSurface(openingPosition, normal, partBounds);

        if (originAtSurface && !openingAtSurface) {
          add('stud', new THREE.Vector3(), new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0));
          break;
        }
      }

      const originAnchored = base.startsWith('stud23');
      add(
        'anti_stud',
        new THREE.Vector3(0, originAnchored ? 0 : -4, 0),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, -1, 0),
        8,
        ANTI_STUD_DEPTH
      );
      break;
    }
    case 'duplo_stud': {
      add(
        'duplo_stud',
        new THREE.Vector3(),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, -1, 0),
        12,
        4.5
      );
      break;
    }
    case 'duplo_train_pin': {
      add(
        'duplo_train_pin',
        new THREE.Vector3(),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 1, 0),
        8.5,
        11
      );
      break;
    }
    case 'duplo_train_socket': {
      add(
        'duplo_train_socket',
        new THREE.Vector3(),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, -1, 0),
        8.5,
        24
      );
      break;
    }
    case 'duplo_anti_stud': {
      add(
        'duplo_anti_stud',
        new THREE.Vector3(),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 1, 0),
        16,
        11
      );
      break;
    }
    case 'duplo_anti_stud_tube': {
      const wideUnderside = base === 'stud11';
      add(
        'duplo_anti_stud',
        new THREE.Vector3(0, wideUnderside ? -9 : -4, 0),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, -1, 0),
        16,
        wideUnderside ? 9 : 11
      );
      break;
    }
    case 'technic_hole': {
      add(
        'technic_hole',
        new THREE.Vector3(),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, 1, 0),
        TECHNIC_HOLE_DIAMETER_LDU / 2,
        10
      );
      break;
    }
    case 'axle_hole': {
      add(
        'axle_hole',
        new THREE.Vector3(),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, 1, 0),
        6,
        4
      );
      break;
    }
    case 'axle': {
      if (!metrics) break;
      const scaleY = new THREE.Vector3()
        .setFromMatrixColumn(instance.matrix, 1)
        .length();
      const length = (metrics.max.y - metrics.min.y) * scaleY;
      if (length < 6) break;
      const slideLength = base === 'axlehol8' ? length + 5 : length;
      const direction =
        base === 'axleend20'
          ? new THREE.Vector3(0, -1, 0)
          : new THREE.Vector3(0, 1, 0);
      add(
        'axle',
        primitiveCenter,
        direction,
        direction,
        4,
        length,
        slideLength
      );
      break;
    }
    case 'technic_pin': {
      add(
        'technic_pin',
        new THREE.Vector3(),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, -1, 0),
        6,
        20,
        20
      );
      break;
    }
    case 'clip': {
      add(
        'clip',
        new THREE.Vector3(),
        localYAxis,
        localYAxis,
        connectorRadius('clip'),
        connectorDepth('clip')
      );
      break;
    }
    case 'hinge_socket':
    case 'hinge_plug': {
      const kind: ConnectorKind =
        instance.primitive === 'hinge_socket' ? 'hinge_socket' : 'hinge_plug';
      add(
        kind,
        hingePrimitiveLocalPosition(base),
        localYAxis,
        localYAxis,
        6,
        8
      );
      break;
    }
    case 'ball': {
      if (!isBallPart(part)) break;
      const radius = metrics
        ? Math.max(
            metrics.max.x - metrics.min.x,
            metrics.max.y - metrics.min.y,
            metrics.max.z - metrics.min.z
          ) / 2
        : 8;
      const kind: ConnectorKind = radius >= 10 ? 'large_ball' : 'towball';
      add(kind, new THREE.Vector3(), localYAxis, localYAxis, radius, radius * 2);
      break;
    }
    case 'ball_socket': {
      if (!isBallPart(part)) break;
      for (const position of ballSocketLocalPositions(base)) {
        add(
          'towball_socket',
          position,
          localYAxis,
          localYAxis,
          8,
          8
        );
      }
      break;
    }
    case 'wheel_pin': {
      if (!isWheelPart(part)) break;
      add(
        'wheel_pin',
        new THREE.Vector3(),
        localYAxis,
        localYAxis,
        WHEEL_PIN_DIAMETER_LDU / 2,
        6
      );
      break;
    }
    case 'wheel_hole': {
      if (!isWheelPart(part)) break;
      add(
        'wheel_hole',
        new THREE.Vector3(),
        localNegativeYAxis,
        localYAxis,
        WHEEL_PIN_DIAMETER_LDU / 2,
        6
      );
      break;
    }
    default:
      break;
  }

  void primitiveCenter;
  return connectors;
}

interface RegistryConnector {
  kind: ConnectorKind;
  position: [number, number, number];
  normal: [number, number, number];
  axis?: [number, number, number];
  radius?: number;
  depth?: number;
  slideLength?: number;
  systemScale?: LegoSystemScale;
}

const MINIFIG_PREFIXES = [
  '973',
  '970',
  '3626',
  '981',
  '982',
  '983',
  '3815',
  '3816',
  '3817',
  '3818',
  '3819',
  '3820',
  '28621',
];

function isMinifigPart(part: LegoPartDefinition): boolean {
  const key = partKey(part.id);
  return MINIFIG_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function isSystemBrickForHybrid(part?: LegoPartDefinition): boolean {
  if (!part) return true;
  if (part.dimensions.heightPlates < 3) return false;
  if (Math.min(part.dimensions.studsX, part.dimensions.studsZ) < 2) return false;
  const text = `${part.name} ${part.category}`.toLowerCase();
  if (/baseplate|tile|plate|slope|round|curved/.test(text) && !/brick/.test(text)) return false;
  return true;
}

function isDuploFigure(part?: LegoPartDefinition): boolean {
  if (!part) return false;
  return /duplo.*(figure|person|body|head|torso)|minifig/i.test(`${part.name} ${part.category}`);
}

function isBaseplate(part?: LegoPartDefinition): boolean {
  if (!part) return false;
  return /baseplate/i.test(`${part.name} ${part.category}`);
}

function isRoundedDuplo(part?: LegoPartDefinition): boolean {
  if (!part) return false;
  return /round|curved|corner|arch/i.test(part.name);
}

function isDuploOnSystemAllowed(duploPart?: LegoPartDefinition, systemPart?: LegoPartDefinition): boolean {
  if (isDuploFigure(duploPart)) return false;
  if (!systemPart) return true;
  const text = `${systemPart.name} ${systemPart.category}`.toLowerCase();
  if (!/brick|plate/.test(text)) return false;
  if (isBaseplate(systemPart) && isRoundedDuplo(duploPart)) return false;
  return true;
}

function registryConnectors(part: LegoPartDefinition): RegistryConnector[] {
  const key = partKey(part.id);
  const entries: RegistryConnector[] = [];
  const add = (entry: RegistryConnector) => entries.push(entry);

  if (key === '11090') {
    add({
      kind: 'clip',
      position: [0, 30, 0],
      normal: [0, 1, 0],
      axis: [0, 1, 0],
      radius: 4,
      depth: 8,
    });
    add({
      kind: 'bar_hole',
      position: [0, 10, 0],
      normal: [0, 1, 0],
      axis: [0, 1, 0],
      radius: 4,
      depth: 10,
      slideLength: 20,
    });
  }

  if (key.startsWith('48729')) {
    add({
      kind: 'bar',
      position: [0, 13.3, 0],
      normal: [0, -1, 0],
      axis: [0, -1, 0],
      radius: 4,
      depth: 22.6,
      slideLength: 22.6,
    });
    add({
      kind: 'clip',
      position: [0, 24.6, 0],
      normal: [0, 0, 1],
      axis: [0, 0, 1],
      radius: 4,
      depth: 8,
    });
  }

  if (key.startsWith('64567')) {
    add({
      kind: 'bar',
      position: [0, 16.75, 0],
      normal: [0, 1, 0],
      axis: [0, 1, 0],
      radius: 4,
      depth: 13.5,
      slideLength: 13.5,
    });
    add({
      kind: 'bar_hole',
      position: [0, 33, 0],
      normal: [0, 1, 0],
      axis: [0, 1, 0],
      radius: 4,
      depth: 4,
    });
    add({
      kind: 'bar_hole',
      position: [0, 7, 0],
      normal: [0, -1, 0],
      axis: [0, -1, 0],
      radius: 4,
      depth: 4,
    });
  }

  if (key === '6628') {
    add({
      kind: 'technic_pin',
      position: [0, 8, 0],
      normal: [1, 0, 0],
      axis: [1, 0, 0],
      radius: 4,
      depth: 24,
    });
    add({
      kind: 'towball',
      position: [-10, 8, 0],
      normal: [-1, 0, 0],
      axis: [-1, 0, 0],
      radius: 8,
      depth: 16,
    });
  }

  if (key.startsWith('973')) {
    add({
      kind: 'minifig_neck_plug',
      position: [0, 36, 0],
      normal: [0, 1, 0],
      axis: [0, 1, 0],
      radius: 6,
      depth: 8,
    });
    for (const sign of [-1, 1] as const) {
      add({
        kind: 'minifig_arm_socket',
        position: [sign * 15.552, 23, 0],
        normal: [sign * 0.986, 0.166, 0],
        axis: [sign * 0.986, 0.166, 0],
        radius: 4,
        depth: 6,
      });
      add({
        kind: 'minifig_torso_socket',
        position: [sign * 10, 0, 0],
        normal: [0, -1, 0],
        axis: [0, -1, 0],
        radius: 6,
        depth: 11,
      });
    }
  }

  if (key.startsWith('3626') || key.startsWith('28621')) {
    add({
      kind: 'minifig_head_socket',
      position: [0, 4, 0],
      normal: [0, -1, 0],
      axis: [0, -1, 0],
      radius: 6,
      depth: 8,
    });
  }

  const combinedHipsLegs = key.startsWith('970c') || key.startsWith('3815c');

  if (combinedHipsLegs) {
    for (const sign of [-1, 1] as const) {
      add({
        kind: 'minifig_hip_plug',
        position: [sign * 10, 40, 0],
        normal: [0, 1, 0],
        axis: [0, 1, 0],
        radius: 6,
        depth: 11,
      });
      add({
        kind: 'anti_stud',
        position: [sign * 10, 0, 0],
        normal: [0, -1, 0],
        axis: [0, -1, 0],
        radius: 8,
        depth: ANTI_STUD_DEPTH,
      });
    }
  }

  if ((key === '970' || key.startsWith('3815')) && !combinedHipsLegs) {
    for (const sign of [-1, 1] as const) {
      add({
        kind: 'minifig_hip_plug',
        position: [sign * 10, 21.74, 0],
        normal: [0, 1, 0],
        axis: [0, 1, 0],
        radius: 6,
        depth: 11,
      });
      add({
        kind: 'minifig_hip_pin',
        position: [sign * 10, 9.74, 0],
        normal: [sign, 0, 0],
        axis: [sign, 0, 0],
        radius: 3,
        depth: 6,
      });
    }
  }

  if (key.startsWith('3816')) {
    add({
      kind: 'minifig_leg_socket',
      position: [-10, 28, 0],
      normal: [1, 0, 0],
      axis: [1, 0, 0],
      radius: 3,
      depth: 6,
    });
    add({
      kind: 'anti_stud',
      position: [-10, 0, 0],
      normal: [0, -1, 0],
      axis: [0, -1, 0],
      radius: 8,
      depth: ANTI_STUD_DEPTH,
    });
  }

  if (key.startsWith('3817')) {
    add({
      kind: 'minifig_leg_socket',
      position: [10, 28, 0],
      normal: [-1, 0, 0],
      axis: [-1, 0, 0],
      radius: 3,
      depth: 6,
    });
    add({
      kind: 'anti_stud',
      position: [10, 0, 0],
      normal: [0, -1, 0],
      axis: [0, -1, 0],
      radius: 8,
      depth: ANTI_STUD_DEPTH,
    });
  }

  const armMirror =
    key.startsWith('981') || key.startsWith('3819')
      ? -1
      : key.startsWith('982') || key.startsWith('3818')
        ? 1
        : 0;

  if (armMirror !== 0) {
    add({
      kind: 'minifig_arm_plug',
      position: [0, 22.44, 0],
      normal: [armMirror, 0, 0],
      axis: [armMirror, 0, 0],
      radius: 3,
      depth: 6,
    });
    add({
      kind: 'minifig_wrist_socket',
      position: [-armMirror * 5, 3.54, 9.9],
      normal: [0, 0, 1],
      axis: [0, 0, 1],
      radius: 2.5,
      depth: 6,
    });
  }

  if (key.startsWith('983') || key.startsWith('3820')) {
    add({
      kind: 'minifig_hand_plug',
      position: [0, 4.61, -13],
      normal: [0, 0, -1],
      axis: [0, 0, -1],
      radius: 2.5,
      depth: 4,
    });
    add({
      kind: 'minifig_hand_grip',
      position: [0, 0.108, 8.518],
      normal: [0, 1, 0],
      axis: [0, 1, 0],
      radius: 4,
      depth: 8,
    });
  }

  return entries;
}

function isRegistryAuthoritative(part: LegoPartDefinition): boolean {
  const key = partKey(part.id);
  if (key === '11090' || key === '6628' || key === '3700') return true;
  if (key.startsWith('64567')) return true;
  if (isMinifigPart(part)) return true;
  return registryConnectors(part).length > 0;
}

function buildRegistryConnectors(
  part: LegoPartDefinition,
  systemScale: LegoSystemScale,
  startIndex: number
): PartConnector[] {
  return registryConnectors(part).map((entry, offset) =>
    makeConnector(
      entry.kind,
      roleForKind(entry.kind),
      new THREE.Vector3(...entry.position),
      new THREE.Vector3(...entry.normal),
      new THREE.Vector3(...(entry.axis ?? entry.normal)),
      entry.systemScale ?? systemScale,
      'extracted',
      priorityForKind(entry.kind),
      startIndex + offset,
      entry.radius ?? connectorRadius(entry.kind),
      entry.depth ?? connectorDepth(entry.kind),
      'registry',
      entry.slideLength
    )
  );
}

function connectorDistanceLDU(a: PartConnector, b: PartConnector): number {
  return vec3(a.localPosition).distanceTo(vec3(b.localPosition));
}

function sameDirection(a: [number, number, number], b: [number, number, number], threshold: number): boolean {
  return vec3(a).normalize().dot(vec3(b).normalize()) > threshold;
}

function isBallConnector(kind: ConnectorKind): boolean {
  return (
    kind === 'towball' ||
    kind === 'towball_socket' ||
    kind === 'large_ball' ||
    kind === 'large_ball_socket'
  );
}

function dedupeConnectors(connectors: PartConnector[]): PartConnector[] {
  const result: PartConnector[] = [];

  for (const connector of connectors) {
    const duplicateIndex = result.findIndex(
      (existing) =>
        existing.kind === connector.kind &&
        connectorDistanceLDU(existing, connector) < 1 &&
        (isBallConnector(connector.kind) ||
          sameDirection(existing.localNormal, connector.localNormal, 0.98))
    );

    if (duplicateIndex < 0) {
      result.push(connector);
      continue;
    }

    const existing = result[duplicateIndex];
    const preferRegistry =
      connector.primitive === 'registry' && existing.primitive !== 'registry';
    if (
      preferRegistry ||
      (existing.source === 'inferred' && connector.source === 'extracted')
    ) {
      result[duplicateIndex] = connector;
    }
  }

  return result;
}

function mergeConnectors(
  extracted: PartConnector[],
  inferred: PartConnector[],
  authoritative: boolean
): PartConnector[] {
  if (extracted.length === 0) return dedupeConnectors(inferred);
  if (authoritative) return dedupeConnectors(extracted);

  const merged = [...extracted];
  const extractedKinds = new Set(extracted.map((connector) => connector.kind));
  const hasShaft = extracted.some(
    (connector) =>
      connector.kind === 'bar' ||
      connector.kind === 'axle' ||
      connector.kind === 'technic_pin'
  );
  const hasTopStud = extracted.some(
    (connector) =>
      (connector.kind === 'stud' || connector.kind === 'duplo_stud') &&
      connector.localNormal[1] > 0.9
  );

  for (const connector of inferred) {
    if (connector.kind === 'generic_surface') {
      merged.push(connector);
      continue;
    }

    if (extractedKinds.has(connector.kind)) continue;

    if (
      hasShaft &&
      !hasTopStud &&
      (connector.kind === 'stud' ||
        connector.kind === 'anti_stud' ||
        connector.kind === 'duplo_stud' ||
        connector.kind === 'duplo_anti_stud')
    ) {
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

interface CylinderSegment {
  p0: THREE.Vector3;
  p1: THREE.Vector3;
  axis: THREE.Vector3;
  radius: number;
  length: number;
}

function mergeCylinderSegments(
  segments: CylinderSegment[]
): Array<{ center: THREE.Vector3; axis: THREE.Vector3; radius: number; length: number }> {
  const groups: Array<{
    axis: THREE.Vector3;
    origin: THREE.Vector3;
    points: THREE.Vector3[];
    radius: number;
  }> = [];

  for (const segment of segments) {
    let group = groups.find((candidate) => {
      if (Math.abs(candidate.axis.dot(segment.axis)) < 0.995) return false;
      const offset = segment.p0.clone().sub(candidate.origin);
      const perpendicular = offset
        .clone()
        .sub(candidate.axis.clone().multiplyScalar(offset.dot(candidate.axis)));
      return perpendicular.length() < 1.5;
    });

    if (!group) {
      group = {
        axis: segment.axis.clone(),
        origin: segment.p0.clone(),
        points: [],
        radius: segment.radius,
      };
      groups.push(group);
    }

    group.points.push(segment.p0.clone(), segment.p1.clone());
    group.radius = Math.max(group.radius, segment.radius);
  }

  return groups.map((group) => {
    const axis = group.axis.clone().normalize();
    const projections = group.points.map((point) => point.dot(axis));
    const min = Math.min(...projections);
    const max = Math.max(...projections);
    const perpendicularOrigin = group.origin
      .clone()
      .sub(axis.clone().multiplyScalar(group.origin.dot(axis)));
    const center = perpendicularOrigin.add(axis.clone().multiplyScalar((min + max) / 2));

    return { center, axis, radius: group.radius, length: max - min };
  });
}

function extractBarConnectors(
  parsed: ParsedPrimitiveTree,
  systemScale: LegoSystemScale,
  yMax: number,
  startIndex: number
): PartConnector[] {
  const segments: CylinderSegment[] = [];

  for (const cylinder of parsed.cylinders) {
    if (!cylinder.full) continue;

    const columnX = new THREE.Vector3().setFromMatrixColumn(cylinder.matrix, 0);
    const columnY = new THREE.Vector3().setFromMatrixColumn(cylinder.matrix, 1);
    const columnZ = new THREE.Vector3().setFromMatrixColumn(cylinder.matrix, 2);
    const rx = columnX.length();
    const rz = columnZ.length();
    if (Math.abs(rx - rz) > 0.6) continue;

    const radius = (rx + rz) / 2;
    if (radius < 3.4 || radius > 4.6) continue;

    const length = columnY.length();
    if (length < 6) continue;

    const p0 = new THREE.Vector3().applyMatrix4(cylinder.matrix);
    const p1 = new THREE.Vector3(0, 1, 0).applyMatrix4(cylinder.matrix);
    const axis = p1.clone().sub(p0);
    if (axis.lengthSq() < 1e-8) continue;
    axis.normalize();

    segments.push({ p0, p1, axis, radius, length });
  }

  if (segments.length === 0) return [];

  const connectors: PartConnector[] = [];
  let index = startIndex;

  for (const segment of mergeCylinderSegments(segments)) {
    if (segment.length < 6) continue;
    const position = ldrawPointToBlocchi(segment.center, yMax);
    const axis = ldrawVectorToBlocchi(segment.axis).normalize();

    connectors.push(
      makeConnector(
        'bar',
        roleForKind('bar'),
        position,
        axis,
        axis,
        systemScale,
        'extracted',
        priorityForKind('bar'),
        index++,
        segment.radius,
        segment.length,
        'cylinder',
        segment.length
      )
    );
  }

  return connectors;
}

function cylinderCoverageDegrees(base: string): number | null {
  const match = /^(\d+)-(\d+)cyl/.exec(base);
  if (!match) return null;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!numerator || !denominator) return null;
  return (numerator / denominator) * 360;
}

interface PartialCylinderGroup {
  axis: THREE.Vector3;
  origin: THREE.Vector3;
  points: THREE.Vector3[];
  radius: number;
  cylinders: CylinderInstance[];
}

function extractClipFallbackConnectors(
  parsed: ParsedPrimitiveTree,
  part: LegoPartDefinition,
  title: string,
  systemScale: LegoSystemScale,
  yMax: number,
  startIndex: number,
  existing: PartConnector[]
): PartConnector[] {
  if (existing.some((connector) => connector.kind === 'clip')) return [];

  const text = `${title} ${part.name} ${part.category}`.toLowerCase();
  if (!/\bclip\b/.test(text)) return [];

  const groups: PartialCylinderGroup[] = [];

  for (const cylinder of parsed.cylinders) {
    if (cylinder.full) continue;

    const coverage = cylinderCoverageDegrees(cylinder.base);
    if (coverage === null || coverage >= 359) continue;

    const columnX = new THREE.Vector3().setFromMatrixColumn(cylinder.matrix, 0);
    const columnY = new THREE.Vector3().setFromMatrixColumn(cylinder.matrix, 1);
    const columnZ = new THREE.Vector3().setFromMatrixColumn(cylinder.matrix, 2);
    const rx = columnX.length();
    const rz = columnZ.length();
    if (Math.abs(rx - rz) > 0.6) continue;

    const radius = (rx + rz) / 2;
    if (radius < 3.4 || radius > 4.6) continue;

    const length = columnY.length();
    if (length < 6 || length > 24) continue;

    const p0 = new THREE.Vector3().applyMatrix4(cylinder.matrix);
    const p1 = new THREE.Vector3(0, 1, 0).applyMatrix4(cylinder.matrix);
    const axis = p1.clone().sub(p0);
    if (axis.lengthSq() < 1e-8) continue;
    axis.normalize();

    let group = groups.find((candidate) => {
      if (Math.abs(candidate.axis.dot(axis)) < 0.995) return false;
      const offset = p0.clone().sub(candidate.origin);
      const perpendicular = offset
        .clone()
        .sub(candidate.axis.clone().multiplyScalar(offset.dot(candidate.axis)));
      if (perpendicular.length() >= 1.5) return false;

      const projections = candidate.points.map((point) =>
        point.dot(candidate.axis)
      );
      const min = Math.min(...projections);
      const max = Math.max(...projections);
      const newMin = Math.min(p0.dot(candidate.axis), p1.dot(candidate.axis));
      const newMax = Math.max(p0.dot(candidate.axis), p1.dot(candidate.axis));
      return newMin <= max + 2 && newMax >= min - 2;
    });

    if (!group) {
      group = {
        axis: axis.clone(),
        origin: p0.clone(),
        points: [],
        radius,
        cylinders: [],
      };
      groups.push(group);
    }

    group.points.push(p0.clone(), p1.clone());
    group.radius = Math.max(group.radius, radius);
    group.cylinders.push(cylinder);
  }

  const connectors: PartConnector[] = [];
  let index = startIndex;

  for (const group of groups) {
    const axis = group.axis.clone().normalize();
    const projections = group.points.map((point) => point.dot(axis));
    const min = Math.min(...projections);
    const max = Math.max(...projections);
    const length = max - min;
    if (length < 6 || length > 24) continue;

    const perpendicularOrigin = group.origin
      .clone()
      .sub(axis.clone().multiplyScalar(group.origin.dot(axis)));
    const center = perpendicularOrigin.add(
      axis.clone().multiplyScalar((min + max) / 2)
    );

    const reference =
      Math.abs(axis.x) < 0.9
        ? new THREE.Vector3(1, 0, 0)
        : new THREE.Vector3(0, 1, 0);
    const u = reference
      .clone()
      .sub(axis.clone().multiplyScalar(reference.dot(axis)))
      .normalize();
    const v = axis.clone().cross(u).normalize();
    const bins = new Array<boolean>(360).fill(false);

    for (const cylinder of group.cylinders) {
      const coverage = cylinderCoverageDegrees(cylinder.base);
      if (coverage === null) continue;
      const steps = Math.max(12, Math.ceil(coverage / 3));

      for (let step = 0; step <= steps; step++) {
        const theta = ((coverage * Math.PI) / 180) * (step / steps);
        const direction = new THREE.Vector3(
          Math.cos(theta),
          0,
          Math.sin(theta)
        ).transformDirection(cylinder.matrix);
        const perpendicular = direction
          .clone()
          .sub(axis.clone().multiplyScalar(direction.dot(axis)));
        if (perpendicular.lengthSq() < 1e-6) continue;
        perpendicular.normalize();

        const angle = Math.atan2(perpendicular.dot(v), perpendicular.dot(u));
        let bin = Math.floor(((angle + Math.PI) / (Math.PI * 2)) * 360) % 360;
        if (bin < 0) bin += 360;
        bins[bin] = true;
      }
    }

    let bestStart = 0;
    let bestLength = 0;
    let currentStart = -1;
    let currentLength = 0;

    for (let i = 0; i < 720; i++) {
      if (!bins[i % 360]) {
        if (currentStart < 0) currentStart = i;
        currentLength++;
        if (currentLength > bestLength && currentLength <= 360) {
          bestLength = currentLength;
          bestStart = currentStart;
        }
      } else {
        currentStart = -1;
        currentLength = 0;
      }
    }

    if (bestLength < 60 || bestLength > 300) continue;

    const centerBin = (bestStart + bestLength / 2) % 360;
    const angle = (centerBin / 360) * Math.PI * 2 - Math.PI;
    const normalLDraw = u
      .clone()
      .multiplyScalar(Math.cos(angle))
      .add(v.clone().multiplyScalar(Math.sin(angle)))
      .normalize();

    connectors.push(
      makeConnector(
        'clip',
        roleForKind('clip'),
        ldrawPointToBlocchi(center, yMax),
        ldrawVectorToBlocchi(normalLDraw).normalize(),
        ldrawVectorToBlocchi(axis).normalize(),
        systemScale,
        'extracted',
        priorityForKind('clip'),
        index++,
        connectorRadius('clip'),
        connectorDepth('clip'),
        'clip-fallback'
      )
    );
  }

  return connectors;
}

function uniqueGridCoordinates(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const result: number[] = [];
  for (const value of sorted) {
    if (
      result.length === 0 ||
      Math.abs(value - result[result.length - 1]) > 1
    ) {
      result.push(value);
    }
  }
  return result;
}

function buildAntiStudGrid(
  part: LegoPartDefinition,
  systemScale: LegoSystemScale,
  partBounds: BoundsLDU | null,
  connectors: PartConnector[],
  startIndex: number
): PartConnector[] {
  if (part.isFlexible) return [];

  const name = part.name.toLowerCase();
  const text = `${part.name} ${part.category}`.toLowerCase();
  if (/baseplate/.test(text)) return [];
  if (/\bpin\b|\baxle\b|\bbar\b|\brod\b/.test(name)) return [];

  const shouldGenerate =
    part.hasStuds ||
    /brick|plate|technic|tile|slope|arch|wedge|curved|round|duplo/.test(text);
  if (!shouldGenerate) return [];

  const topStuds = connectors.filter(
    (connector) =>
      (connector.kind === 'stud' || connector.kind === 'duplo_stud') &&
      connector.localNormal[1] > 0.9
  );
  const hasShaft = connectors.some(
    (connector) =>
      connector.kind === 'bar' ||
      connector.kind === 'bar_hole' ||
      connector.kind === 'axle' ||
      connector.kind === 'technic_pin'
  );
  if (topStuds.length === 0 && hasShaft) return [];

  const pitch = systemScale === 'duplo' ? DUPLO_PITCH : SYSTEM_PITCH;
  let xs: number[];
  let zs: number[];

  if (topStuds.length > 0) {
    xs = uniqueGridCoordinates(
      topStuds.map((connector) => connector.localPosition[0])
    );
    zs = uniqueGridCoordinates(
      topStuds.map((connector) => connector.localPosition[2])
    );
  } else {
    if (!partBounds) return [];
    const measuredNx = Math.max(
      1,
      Math.round((partBounds.max.x - partBounds.min.x) / pitch)
    );
    const measuredNz = Math.max(
      1,
      Math.round((partBounds.max.z - partBounds.min.z) / pitch)
    );
    const nominalMax = part.isFallback
      ? Number.POSITIVE_INFINITY
      : Math.max(part.dimensions.studsX, part.dimensions.studsZ, 1);
    const nx = Math.min(measuredNx, nominalMax);
    const nz = Math.min(measuredNz, nominalMax);
    xs = Array.from({ length: nx }, (_, index) => (index - (nx - 1) / 2) * pitch);
    zs = Array.from({ length: nz }, (_, index) => (index - (nz - 1) / 2) * pitch);
  }

  const kind: ConnectorKind =
    systemScale === 'duplo' ? 'duplo_anti_stud' : 'anti_stud';

  const result: PartConnector[] = [];
  let index = startIndex;

  for (const x of xs) {
    for (const z of zs) {
      result.push(
        makeConnector(
          kind,
          roleForKind(kind),
          new THREE.Vector3(x, 0, z),
          new THREE.Vector3(0, -1, 0),
          new THREE.Vector3(0, -1, 0),
          systemScale,
          'extracted',
          priorityForKind(kind),
          index++,
          connectorRadius(kind),
          connectorDepth(kind),
          'grid'
        )
      );
    }
  }

  return result;
}

function mergeAxleConnectors(
  connectors: PartConnector[],
  startIndex: number
): PartConnector[] {
  const axles = connectors.filter((connector) => connector.kind === 'axle');
  if (axles.length <= 1) return connectors;

  const groups: Array<{
    axis: THREE.Vector3;
    origin: THREE.Vector3;
    points: THREE.Vector3[];
    template: PartConnector;
    count: number;
  }> = [];

  for (const axle of axles) {
    const axis = vec3(axle.localAxis).normalize();
    const position = vec3(axle.localPosition);
    const half = (axle.slideLengthLDU ?? 0) / 2;
    const p0 = position.clone().sub(axis.clone().multiplyScalar(half));
    const p1 = position.clone().add(axis.clone().multiplyScalar(half));

    let group = groups.find((candidate) => {
      if (Math.abs(candidate.axis.dot(axis)) < 0.995) return false;
      const offset = position.clone().sub(candidate.origin);
      const perpendicular = offset
        .clone()
        .sub(candidate.axis.clone().multiplyScalar(offset.dot(candidate.axis)));
      if (perpendicular.length() >= 1.5) return false;

      const projections = candidate.points.map((point) =>
        point.dot(candidate.axis)
      );
      const min = Math.min(...projections);
      const max = Math.max(...projections);
      const newMin = Math.min(p0.dot(candidate.axis), p1.dot(candidate.axis));
      const newMax = Math.max(p0.dot(candidate.axis), p1.dot(candidate.axis));
      return newMin <= max + 2 && newMax >= min - 2;
    });

    if (!group) {
      group = {
        axis: axis.clone(),
        origin: position.clone(),
        points: [],
        template: axle,
        count: 0,
      };
      groups.push(group);
    }

    group.points.push(p0, p1);
    group.count += 1;
  }

  const others = connectors.filter((connector) => connector.kind !== 'axle');
  let index = startIndex;
  const merged: PartConnector[] = [];

  for (const group of groups) {
    if (group.count === 1) {
      merged.push(group.template);
      continue;
    }

    const axis = group.axis.clone().normalize();
    const projections = group.points.map((point) => point.dot(axis));
    const min = Math.min(...projections);
    const max = Math.max(...projections);
    const perpendicularOrigin = group.origin
      .clone()
      .sub(axis.clone().multiplyScalar(group.origin.dot(axis)));
    const center = perpendicularOrigin.add(axis.clone().multiplyScalar((min + max) / 2));

    merged.push(
      makeConnector(
        'axle',
        group.template.role,
        center,
        axis,
        axis,
        group.template.systemScale,
        'extracted',
        group.template.priority,
        index++,
        group.template.radiusLDU,
        group.template.depthLDU,
        'merged-axle',
        max - min
      )
    );
  }

  return [...others, ...merged];
}

function isBarCoveredByRegistry(
  bar: PartConnector,
  registry: PartConnector
): boolean {
  if (bar.kind !== 'bar') return false;
  if (registry.kind !== 'bar' && registry.kind !== 'bar_hole') return false;

  const barAxis = vec3(bar.localAxis).normalize();
  const registryAxis = vec3(registry.localAxis).normalize();
  if (Math.abs(barAxis.dot(registryAxis)) < 0.98) return false;

  const barPosition = vec3(bar.localPosition);
  const registryPosition = vec3(registry.localPosition);
  const offset = barPosition.clone().sub(registryPosition);
  const perpendicular = offset
    .clone()
    .sub(registryAxis.clone().multiplyScalar(offset.dot(registryAxis)));
  if (perpendicular.length() > 1.5) return false;

  const registryHalf = (registry.slideLengthLDU ?? 0) / 2;
  const center = offset.dot(registryAxis);
  return center >= -registryHalf - 1 && center <= registryHalf + 1;
}

function ldrawPartTitle(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    if (!/^0\s+/.test(line)) continue;
    if (/^0\s+(Name:|!)/i.test(line)) continue;
    return line.replace(/^0\s+/, '').trim();
  }
  return '';
}

function suppressHollowStudsAtShaftEnds(
  connectors: PartConnector[],
  title: string
): PartConnector[] {
  if (/\bstuds?\b/i.test(title)) return connectors;

  const shafts = connectors.filter(
    (connector) =>
      (connector.kind === 'bar' || connector.kind === 'axle') &&
      (connector.slideLengthLDU ?? 0) >= 6
  );
  if (shafts.length === 0) return connectors;

  return connectors.filter((connector) => {
    if (connector.kind !== 'stud') return true;
    const primitive = connector.primitive?.toLowerCase() ?? '';
    if (!primitive.includes('stud2') && !primitive.includes('stud15')) {
      return true;
    }

    const position = vec3(connector.localPosition);
    for (const shaft of shafts) {
      const axis = vec3(shaft.localAxis).normalize();
      const offset = position.clone().sub(vec3(shaft.localPosition));
      const axial = offset.dot(axis);
      const half = (shaft.slideLengthLDU ?? 0) / 2;
      const margin = 14;
      const nearStart = axial <= -half + margin && axial >= -half - margin;
      const nearFinish = axial >= half - margin && axial <= half + margin;
      if (!nearStart && !nearFinish) continue;

      const perpendicular = offset
        .clone()
        .sub(axis.clone().multiplyScalar(axial));
      if (perpendicular.length() <= 12) return false;
    }

    return true;
  });
}

function inferConnectors(part: LegoPartDefinition): PartConnector[] {
  if (part.isFlexible) return [];
  if (isRegistryAuthoritative(part)) return [];

  const scale = detectSystemScale(part);
  const isDuplo = scale === 'duplo';
  const pitch = isDuplo ? DUPLO_PITCH : SYSTEM_PITCH;
  const size = part.lduSize;
  const nx = Math.max(1, Math.round(size.x / pitch));
  const nz = Math.max(1, Math.round(size.z / pitch));
  const height = Math.max(4, size.y);
  const text = `${part.name} ${part.category}`.toLowerCase();
  const isTile = /tile|smooth|flat tile/.test(text);
  const isBase = /baseplate/.test(text);
  const isTechnic = /technic|beam|connector|ø4\.85|hole/.test(text);
  const isPin = /\bpin\b/.test(part.name.toLowerCase());
  const isAxle = /\baxle\b/.test(part.name.toLowerCase());
  const isBar = /\bbar\b|\brod\b|antenna/i.test(part.name);
  const isBeam = /beam/.test(text);
  const isWheelPin = /wheel pin/i.test(part.name);
  const isWheelHole = /wheel.*(hole|hub)|rim/i.test(part.name);

  const studKind: ConnectorKind = isDuplo ? 'duplo_stud' : 'stud';
  const antiKind: ConnectorKind = isDuplo ? 'duplo_anti_stud' : 'anti_stud';
  const connectors: PartConnector[] = [];
  let index = 0;

  const add = (
    kind: ConnectorKind,
    position: THREE.Vector3,
    normal: THREE.Vector3,
    axis: THREE.Vector3 = normal,
    priority: number = priorityForKind(kind),
    slideLength?: number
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
        connectorDepth(kind),
        undefined,
        slideLength
      )
    );
  };

  if (part.hasStuds && !isPin && !isAxle && !isBar && !isWheelPin && !isWheelHole && !isTile) {
    for (let ix = 0; ix < nx; ix++) {
      for (let iz = 0; iz < nz; iz++) {
        const x = (ix - (nx - 1) / 2) * pitch;
        const z = (iz - (nz - 1) / 2) * pitch;
        add(studKind, new THREE.Vector3(x, height, z), new THREE.Vector3(0, 1, 0));
      }
    }
  }

  const shouldInferAntiStuds =
    !isBase &&
    !isPin &&
    !isAxle &&
    !isBar &&
    !isWheelPin &&
    !isWheelHole &&
    (part.hasStuds ||
      isTechnic ||
      /brick|plate|technic|tile|slope|arch|wedge|curved|round/i.test(text));

  if (shouldInferAntiStuds) {
    for (let ix = 0; ix < nx; ix++) {
      for (let iz = 0; iz < nz; iz++) {
        const x = (ix - (nx - 1) / 2) * pitch;
        const z = (iz - (nz - 1) / 2) * pitch;
        add(antiKind, new THREE.Vector3(x, 0, z), new THREE.Vector3(0, -1, 0));
      }
    }
  }

  if (!isPin && !isAxle && !isBar && !isWheelPin && !isWheelHole) {
    for (const [x, z] of surfaceGrid(nx, nz, pitch)) {
      add('generic_surface', new THREE.Vector3(x, height, z), new THREE.Vector3(0, 1, 0), undefined, 9);
      add('generic_surface', new THREE.Vector3(x, 0, z), new THREE.Vector3(0, -1, 0), undefined, 9);
    }
  }

  if (isTechnic && !isPin && !isAxle && !isBar && !isWheelPin && !isWheelHole) {
    const longAxis = size.x >= size.z ? 'x' : 'z';
    const longLength = longAxis === 'x' ? size.x : size.z;
    const shortLength = longAxis === 'x' ? size.z : size.x;
    const stations = isBeam
      ? Math.max(1, Math.round(longLength / pitch))
      : Math.max(1, Math.round(longLength / pitch) - 1);
    const holeY = Math.min(height - 4, Math.max(4, height / 2 + 2));

    for (let i = 0; i < stations; i++) {
      const station = (i - (stations - 1) / 2) * pitch;
      if (longAxis === 'x') {
        for (const sign of [-1, 1]) {
          add(
            'technic_hole',
            new THREE.Vector3(station, holeY, (sign * shortLength) / 2),
            new THREE.Vector3(0, 0, sign),
            new THREE.Vector3(0, 0, -sign)
          );
        }
      } else {
        for (const sign of [-1, 1]) {
          add(
            'technic_hole',
            new THREE.Vector3((sign * shortLength) / 2, holeY, station),
            new THREE.Vector3(sign, 0, 0),
            new THREE.Vector3(-sign, 0, 0)
          );
        }
      }
    }
  }

  if (isWheelPin || isWheelHole) {
    const dimensions: Array<[number, number, number, number]> = [
      [size.x, 1, 0, 0],
      [size.y, 0, 1, 0],
      [size.z, 0, 0, 1],
    ];
    dimensions.sort((a, b) => b[0] - a[0]);
    const [length, axisX, axisY, axisZ] = dimensions[0];
    const axis = new THREE.Vector3(axisX, axisY, axisZ);
    const center = new THREE.Vector3();
    add(
      isWheelPin ? 'wheel_pin' : 'wheel_hole',
      center,
      axis,
      axis,
      priorityForKind(isWheelPin ? 'wheel_pin' : 'wheel_hole'),
      length
    );
  } else if (isPin || isAxle || isBar) {
    const kind: ConnectorKind = isPin ? 'technic_pin' : isAxle ? 'axle' : 'bar';
    const dimensions: Array<[number, number, number, number]> = [
      [size.x, 1, 0, 0],
      [size.y, 0, 1, 0],
      [size.z, 0, 0, 1],
    ];
    dimensions.sort((a, b) => b[0] - a[0]);
    const [length, axisX, axisY, axisZ] = dimensions[0];
    const axis = new THREE.Vector3(axisX, axisY, axisZ);
    if (axis.lengthSq() < 1e-6) axis.set(0, 0, 1);
    add(
      kind,
      new THREE.Vector3(),
      axis,
      axis,
      priorityForKind(kind),
      kind === 'bar' || kind === 'axle' ? length : undefined
    );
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

async function extractPartConnectors(part: LegoPartDefinition): Promise<PartConnector[]> {
  const preload = await preloadLDrawPart(part.id);
  const title = ldrawPartTitle(preload.rootText);
  const parsed = parsePrimitiveTree(preload.rootPath, preload.rootText, preload.files);
  const yMax = parsed.yMax || part.lduSize.y;
  const systemScale = parsed.instances.some((instance) => isDuploStudPrimitive(instance.path))
    ? 'duplo'
    : detectSystemScale(part);
  const partBounds =
    parsed.bounds && parsed.bounds.max.y > parsed.bounds.min.y
      ? ldrawBoundsToBlocchi(parsed.bounds, yMax)
      : null;

  const connectors: PartConnector[] = [];
  for (const instance of parsed.instances) {
    connectors.push(
      ...extractedConnectorsFromPrimitive(
        instance,
        part,
        yMax,
        systemScale,
        partBounds,
        preload.files,
        connectors.length
      )
    );
  }

  const partCenter = partBounds
    ? new THREE.Vector3()
        .addVectors(partBounds.min, partBounds.max)
        .multiplyScalar(0.5)
    : new THREE.Vector3(0, part.lduSize.y / 2, 0);
  const pinConnectors = connectors.filter(
    (connector) => connector.kind === 'technic_pin'
  );
  if (pinConnectors.length > 1) {
    const filtered = connectors.filter((connector) => {
      if (connector.kind !== 'technic_pin') return true;
      const position = vec3(connector.localPosition);
      const normal = vec3(connector.localNormal);
      return position.clone().sub(partCenter).dot(normal) > -0.5;
    });
    connectors.splice(0, connectors.length, ...filtered);
  }

  connectors.push(
    ...extractBarConnectors(parsed, systemScale, yMax, connectors.length)
  );
  connectors.splice(
    0,
    connectors.length,
    ...suppressHollowStudsAtShaftEnds(connectors, title)
  );
  const registry = buildRegistryConnectors(part, systemScale, connectors.length);
  if (registry.some((connector) => connector.kind === 'bar' || connector.kind === 'bar_hole')) {
    const withoutCoveredBars = connectors.filter(
      (connector) =>
        !registry.some((entry) => isBarCoveredByRegistry(connector, entry))
    );
    connectors.splice(0, connectors.length, ...withoutCoveredBars);
  }
  connectors.push(...registry);
  connectors.push(
    ...extractClipFallbackConnectors(
      parsed,
      part,
      title,
      systemScale,
      yMax,
      connectors.length,
      connectors
    )
  );
  connectors.push(
    ...buildAntiStudGrid(part, systemScale, partBounds, connectors, connectors.length)
  );
  connectors.splice(
    0,
    connectors.length,
    ...mergeAxleConnectors(connectors, connectors.length)
  );
  const studTops = connectors.filter(
    (connector) =>
      connector.kind === 'stud' &&
      connector.source === 'extracted' &&
      !connector.primitive?.includes('stud3')
  );
  const filtered = connectors.filter((connector) => {
    if (!connector.primitive?.includes('stud3')) return true;
    if (connector.kind !== 'stud' && connector.kind !== 'anti_stud') return true;
    return !studTops.some(
      (stud) =>
        Math.hypot(
          connector.localPosition[0] - stud.localPosition[0],
          connector.localPosition[2] - stud.localPosition[2]
        ) < 1.5 &&
        Math.abs(connector.localPosition[1] - stud.localPosition[1]) < 1.5
    );
  });
  return dedupeConnectors(filtered);
}

function getCachedConnectors(part: LegoPartDefinition): PartConnector[] {
  const key = partKey(part.id);
  const signature = partSignature(part);
  const cached = connectorCache.get(key);

  if (cached && cached.signature === signature) {
    return cached.connectors;
  }

  if (cached?.extracted) {
    const connectors = mergeConnectors(
      cached.extracted,
      inferConnectors(part),
      isRegistryAuthoritative(part)
    );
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
      const connectors = mergeConnectors(
        extracted,
        inferConnectors(currentPart),
        isRegistryAuthoritative(currentPart)
      );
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
  stud: ['anti_stud', 'duplo_anti_stud'],
  anti_stud: ['stud', 'duplo_stud'],
  duplo_stud: ['duplo_anti_stud', 'anti_stud'],
  duplo_anti_stud: ['duplo_stud', 'stud'],
  duplo_train_pin: ['duplo_train_socket'],
  duplo_train_socket: ['duplo_train_pin'],
  technic_hole: ['technic_pin'],
  technic_pin: ['technic_hole'],
  axle: ['axle_hole', 'technic_hole'],
  axle_hole: ['axle'],
  bar: ['clip', 'bar_hole', 'minifig_hand_grip'],
  clip: ['bar'],
  bar_hole: ['bar'],
  towball: ['towball_socket'],
  towball_socket: ['towball'],
  large_ball: ['large_ball_socket'],
  large_ball_socket: ['large_ball'],
  wheel_pin: ['wheel_hole'],
  wheel_hole: ['wheel_pin'],
  hinge_socket: ['hinge_plug'],
  hinge_plug: ['hinge_socket'],
  minifig_neck_plug: ['minifig_head_socket'],
  minifig_head_socket: ['minifig_neck_plug'],
  minifig_arm_socket: ['minifig_arm_plug'],
  minifig_arm_plug: ['minifig_arm_socket'],
  minifig_wrist_socket: ['minifig_hand_plug'],
  minifig_hand_plug: ['minifig_wrist_socket'],
  minifig_hand_grip: ['bar'],
  minifig_hip_plug: ['minifig_torso_socket'],
  minifig_torso_socket: ['minifig_hip_plug'],
  minifig_hip_pin: ['minifig_leg_socket'],
  minifig_leg_socket: ['minifig_hip_pin'],
  generic_surface: [],
};

function isHybridStudPair(source: PartConnector, target: PartConnector): boolean {
  return (
    (source.kind === 'anti_stud' && target.kind === 'duplo_stud') ||
    (source.kind === 'duplo_stud' && target.kind === 'anti_stud') ||
    (source.kind === 'duplo_anti_stud' && target.kind === 'stud') ||
    (source.kind === 'stud' && target.kind === 'duplo_anti_stud')
  );
}

function pairJointClass(source: PartConnector, target: PartConnector): ConnectorJoint {
  if (
    (source.kind === 'technic_pin' && target.kind === 'technic_hole') ||
    (source.kind === 'technic_hole' && target.kind === 'technic_pin') ||
    (source.kind === 'wheel_pin' && target.kind === 'wheel_hole') ||
    (source.kind === 'wheel_hole' && target.kind === 'wheel_pin')
  ) {
    return 'frontal';
  }
  if (
    source.kind === 'hinge_socket' ||
    source.kind === 'hinge_plug' ||
    target.kind === 'hinge_socket' ||
    target.kind === 'hinge_plug'
  ) {
    return 'hinge';
  }
  if (
    source.kind === 'towball' ||
    source.kind === 'towball_socket' ||
    source.kind === 'large_ball' ||
    source.kind === 'large_ball_socket' ||
    target.kind === 'towball' ||
    target.kind === 'towball_socket' ||
    target.kind === 'large_ball' ||
    target.kind === 'large_ball_socket'
  ) {
    return 'spherical';
  }
  if (
    source.kind === 'bar' ||
    source.kind === 'clip' ||
    source.kind === 'bar_hole' ||
    source.kind === 'minifig_hand_grip' ||
    source.kind === 'axle' ||
    source.kind === 'axle_hole' ||
    target.kind === 'bar' ||
    target.kind === 'clip' ||
    target.kind === 'bar_hole' ||
    target.kind === 'minifig_hand_grip' ||
    target.kind === 'axle' ||
    target.kind === 'axle_hole'
  ) {
    return 'cylindrical';
  }
  return 'frontal';
}

export function getConnectorPairCompatibility(
  source: PartConnector,
  target: PartConnector,
  sourcePart?: LegoPartDefinition,
  targetPart?: LegoPartDefinition
): PairCompatibility {
  const sameScale = source.systemScale === target.systemScale;
  const hybrid = isHybridStudPair(source, target);
  const baseCompatible = COMPATIBILITY[source.kind]?.includes(target.kind) ?? false;

  let compatible = baseCompatible && (sameScale || hybrid);

  if (compatible && hybrid) {
    if (
      (source.kind === 'anti_stud' && target.kind === 'duplo_stud') ||
      (source.kind === 'duplo_stud' && target.kind === 'anti_stud')
    ) {
      const systemPart = source.kind === 'anti_stud' ? sourcePart : targetPart;
      if (!isSystemBrickForHybrid(systemPart)) compatible = false;
    } else {
      const duploPart = source.kind === 'duplo_anti_stud' ? sourcePart : targetPart;
      const systemPart = source.kind === 'duplo_anti_stud' ? targetPart : sourcePart;
      if (!isDuploOnSystemAllowed(duploPart, systemPart)) compatible = false;
    }
  }

  return {
    compatible,
    hybrid,
    seatOffsetLDU: 0,
    joint: pairJointClass(source, target),
  };
}

function shouldSpin(sourceKind: ConnectorKind, targetKind: ConnectorKind, joint: ConnectorJoint): number {
  if (joint === 'hinge') return 16;
  if (joint === 'spherical') return 1;
  if (
    sourceKind === 'duplo_train_pin' ||
    sourceKind === 'duplo_train_socket' ||
    targetKind === 'duplo_train_pin' ||
    targetKind === 'duplo_train_socket'
  ) {
    return 1;
  }
  if (joint === 'cylindrical') {
    const axleHole =
      (sourceKind === 'axle' && targetKind === 'axle_hole') ||
      (sourceKind === 'axle_hole' && targetKind === 'axle');
    return axleHole ? 4 : 1;
  }
  if (sourceKind.startsWith('minifig_') || targetKind.startsWith('minifig_')) return 1;
  return 4;
}

function rotationForPair(
  source: ConnectorAnchor,
  target: ConnectorAnchor,
  sourceRotation: THREE.Quaternion,
  joint: ConnectorJoint
): THREE.Quaternion | null {
  if (joint === 'spherical') return sourceRotation.clone();

  let desiredAxis: THREE.Vector3;
  if (joint === 'frontal') {
    desiredAxis = target.worldNormal.clone().negate();
  } else if (joint === 'hinge') {
    desiredAxis = target.worldAxis.clone();
  } else {
    desiredAxis = target.worldAxis.clone();
    if (source.worldAxis.dot(desiredAxis) < 0) desiredAxis.negate();
  }

  const sourceAxis = joint === 'frontal' ? source.worldNormal : source.worldAxis;
  if (desiredAxis.lengthSq() < 1e-6 || sourceAxis.lengthSq() < 1e-6) return null;
  desiredAxis.normalize();

  const align = new THREE.Quaternion().setFromUnitVectors(
    sourceAxis.clone().normalize(),
    desiredAxis
  );
  return align.multiply(sourceRotation);
}

function spinAxisFor(
  target: ConnectorAnchor,
  joint: ConnectorJoint
): THREE.Vector3 {
  if (joint === 'frontal') return target.worldNormal.clone().negate();
  return target.worldAxis.clone();
}

function alignAnchors(
  source: ConnectorAnchor,
  target: ConnectorAnchor,
  sourceOrigin: THREE.Vector3,
  sourceRotation: THREE.Quaternion,
  compatibility: PairCompatibility
): { position: THREE.Vector3; rotation: THREE.Quaternion } | null {
  const joint = compatibility.joint;
  const baseRotation = rotationForPair(source, target, sourceRotation, joint);
  if (!baseRotation) return null;

  const spinAxis = spinAxisFor(target, joint);
  if (spinAxis.lengthSq() < 1e-6) spinAxis.set(0, 1, 0);
  spinAxis.normalize();

  const spinSteps = shouldSpin(source.connector.kind, target.connector.kind, joint);
  const localPosition = vec3(source.connector.localPosition).multiplyScalar(LDU_SCALE);
  const sourceSlide = (source.connector.slideLengthLDU ?? 0) * LDU_SCALE;
  const targetSlide = (target.connector.slideLengthLDU ?? 0) * LDU_SCALE;

  let best:
    | { score: number; position: THREE.Vector3; rotation: THREE.Quaternion }
    | null = null;

  for (let step = 0; step < spinSteps; step++) {
    const spin = new THREE.Quaternion().setFromAxisAngle(
      spinAxis,
      ((Math.PI * 2) / spinSteps) * step
    );
    const rotation = spin.clone().multiply(baseRotation);
    const rotatedLocal = localPosition.clone().applyQuaternion(rotation);

    let position: THREE.Vector3;

    if (joint === 'cylindrical' && sourceSlide > 0) {
      const sourceCenter = sourceOrigin.clone().add(rotatedLocal);
      const axisWorld = vec3(source.connector.localAxis)
        .applyQuaternion(rotation)
        .normalize();
      const delta = target.worldPosition.clone().sub(sourceCenter);
      const slide = THREE.MathUtils.clamp(
        delta.dot(axisWorld),
        -sourceSlide / 2,
        sourceSlide / 2
      );
      position = target.worldPosition
        .clone()
        .sub(rotatedLocal)
        .sub(axisWorld.multiplyScalar(slide));
    } else if (joint === 'cylindrical' && targetSlide > 0) {
      const delta = source.worldPosition.clone().sub(target.worldPosition);
      const slide = THREE.MathUtils.clamp(
        delta.dot(target.worldAxis),
        -targetSlide / 2,
        targetSlide / 2
      );
      const point = target.worldPosition
        .clone()
        .addScaledVector(target.worldAxis, slide);
      position = point.sub(rotatedLocal);
    } else {
      position = target.worldPosition.clone().sub(rotatedLocal);
    }

    const score =
      sourceRotation.angleTo(rotation) * 6 +
      position.distanceTo(sourceOrigin) / LDU_SCALE * 0.08;

    if (!best || score < best.score) {
      best = { score, position, rotation };
    }
  }

  return best ? { position: best.position, rotation: best.rotation } : null;
}

export function connectorWorld(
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

function brickQuaternion(brick: PlacedBrick): THREE.Quaternion {
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(...brick.rotation));
}

export function getBrickConnectorAnchors(
  brick: PlacedBrick,
  includeSurfaces: boolean = false
): ConnectorAnchor[] {
  const part = getPartDefinitionOrFallback(brick.partId);
  const connectors = getPartConnectors(brick.partId, part);
  const rotation = brickQuaternion(brick);
  const position = new THREE.Vector3(...brick.position);

  return connectors
    .filter((connector) => includeSurfaces || connector.kind !== 'generic_surface')
    .map((connector) => {
      const world = connectorWorld(connector, rotation, position);
      return {
        brickId: brick.instanceId,
        connector,
        worldPosition: world.position,
        worldNormal: world.normal,
        worldAxis: world.axis,
      };
    });
}

function hybridAlignmentIsOnPitch(
  sourcePosition: THREE.Vector3,
  targetBrick: PlacedBrick,
  targetWorldNormal: THREE.Vector3
): boolean {
  const targetPosition = new THREE.Vector3(...targetBrick.position);
  const inverseTarget = brickQuaternion(targetBrick).invert();
  const localDelta = sourcePosition
    .clone()
    .sub(targetPosition)
    .applyQuaternion(inverseTarget);
  const localNormal = targetWorldNormal.clone().applyQuaternion(inverseTarget);

  for (const axis of ['x', 'y', 'z'] as const) {
    if (Math.abs(localNormal[axis]) >= 0.5) continue;
    const ldu = localDelta[axis] / LDU_SCALE;
    const remainder = Math.abs(ldu) % SYSTEM_PITCH;
    if (remainder > 0.5 && remainder < SYSTEM_PITCH - 0.5) return false;
  }

  return true;
}

export function findConnectorTargets(
  sourceBrick: PlacedBrick,
  sourceConnector: PartConnector,
  bricks: PlacedBrick[],
  maxResults: number = 5000
): ConnectorTarget[] {
  const sourcePart = getPartDefinitionOrFallback(sourceBrick.partId);
  const sourceRotation = brickQuaternion(sourceBrick);
  const sourceWorld = connectorWorld(
    sourceConnector,
    sourceRotation,
    new THREE.Vector3(...sourceBrick.position)
  );
  const sourceAnchor: ConnectorAnchor = {
    brickId: sourceBrick.instanceId,
    connector: sourceConnector,
    worldPosition: sourceWorld.position,
    worldNormal: sourceWorld.normal,
    worldAxis: sourceWorld.axis,
  };
  const targets: ConnectorTarget[] = [];

  for (const brick of bricks) {
    if (brick.instanceId === sourceBrick.instanceId) continue;
    const part = getPartDefinitionOrFallback(brick.partId);
    const rotation = brickQuaternion(brick);
    const position = new THREE.Vector3(...brick.position);

    for (const connector of getPartConnectors(brick.partId, part)) {
      if (connector.kind === 'generic_surface') continue;
      const compatibility = getConnectorPairCompatibility(
        sourceConnector,
        connector,
        sourcePart,
        part
      );
      if (!compatibility.compatible) continue;

      const world = connectorWorld(connector, rotation, position);
      if (
        compatibility.hybrid &&
        !hybridAlignmentIsOnPitch(world.position, brick, world.normal)
      ) {
        continue;
      }

      targets.push({
        brickId: brick.instanceId,
        targetBrick: brick,
        connector,
        worldPosition: world.position,
        worldNormal: world.normal,
        worldAxis: world.axis,
        compatibility,
      });
    }
  }

  targets.sort(
    (a, b) =>
      a.worldPosition.distanceToSquared(sourceAnchor.worldPosition) -
      b.worldPosition.distanceToSquared(sourceAnchor.worldPosition)
  );

  return targets.length > maxResults ? targets.slice(0, maxResults) : targets;
}

export function alignConnectorPair(
  sourceBrick: PlacedBrick,
  sourceConnector: PartConnector,
  targetBrick: PlacedBrick,
  targetConnector: PartConnector
): ConnectorAlignment | null {
  const sourcePart = getPartDefinitionOrFallback(sourceBrick.partId);
  const targetPart = getPartDefinitionOrFallback(targetBrick.partId);
  const compatibility = getConnectorPairCompatibility(
    sourceConnector,
    targetConnector,
    sourcePart,
    targetPart
  );
  if (!compatibility.compatible) return null;

  const sourceRotation = brickQuaternion(sourceBrick);
  const targetRotation = brickQuaternion(targetBrick);
  const sourcePosition = new THREE.Vector3(...sourceBrick.position);
  const targetPosition = new THREE.Vector3(...targetBrick.position);
  const sourceWorld = connectorWorld(sourceConnector, sourceRotation, sourcePosition);
  const targetWorld = connectorWorld(targetConnector, targetRotation, targetPosition);
  const source: ConnectorAnchor = {
    brickId: sourceBrick.instanceId,
    connector: sourceConnector,
    worldPosition: sourceWorld.position,
    worldNormal: sourceWorld.normal,
    worldAxis: sourceWorld.axis,
  };
  const target: ConnectorAnchor = {
    brickId: targetBrick.instanceId,
    connector: targetConnector,
    worldPosition: targetWorld.position,
    worldNormal: targetWorld.normal,
    worldAxis: targetWorld.axis,
  };

  const aligned = alignAnchors(
    source,
    target,
    sourcePosition,
    sourceRotation,
    compatibility
  );
  if (!aligned) return null;

  if (
    compatibility.hybrid &&
    !hybridAlignmentIsOnPitch(aligned.position, targetBrick, target.worldNormal)
  ) {
    return null;
  }

  return {
    position: aligned.position,
    rotation: new THREE.Euler().setFromQuaternion(aligned.rotation, 'XYZ'),
    seatOffsetLDU: 0,
    hybrid: compatibility.hybrid,
    joint: compatibility.joint,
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
  const sourceScale = sourceConnectors[0]?.systemScale ?? 'system';
  const searchRadiusLDU =
    Math.max(options.toleranceLDU ?? 24, 24) +
    (sourceScale === 'duplo' ? 32 : 24);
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
    if (
      tentativePosition.distanceTo(targetPosition) >
      sourceExtent + targetExtent + searchRadius + 1
    ) {
      continue;
    }

    const targetQuaternion = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(...targetBrick.rotation)
    );

    for (const targetConnector of targetConnectors) {
      if (targetConnector.kind === 'generic_surface') continue;
      const targetWorld = connectorWorld(targetConnector, targetQuaternion, targetPosition);

      for (const source of sourceWorlds) {
        if (source.connector.kind === 'generic_surface') continue;
        const compatibility = getConnectorPairCompatibility(
          source.connector,
          targetConnector,
          part,
          targetPart
        );
        if (!compatibility.compatible) continue;

        const connectorDistanceLDU =
          source.world.position.distanceTo(targetWorld.position) / LDU_SCALE;
        if (connectorDistanceLDU > searchRadiusLDU) continue;

        const sourceAnchor: ConnectorAnchor = {
          brickId: '',
          connector: source.connector,
          worldPosition: source.world.position,
          worldNormal: source.world.normal,
          worldAxis: source.world.axis,
        };
        const targetAnchor: ConnectorAnchor = {
          brickId: targetBrick.instanceId,
          connector: targetConnector,
          worldPosition: targetWorld.position,
          worldNormal: targetWorld.normal,
          worldAxis: targetWorld.axis,
        };

        const aligned = alignAnchors(
          sourceAnchor,
          targetAnchor,
          tentativePosition,
          currentQuaternion,
          compatibility
        );
        if (!aligned) continue;

        if (
          compatibility.hybrid &&
          !hybridAlignmentIsOnPitch(
            aligned.position,
            targetBrick,
            targetWorld.normal
          )
        ) {
          continue;
        }

        const cursorDistanceLDU =
          aligned.position.distanceTo(tentativePosition) / LDU_SCALE;
        if (cursorDistanceLDU > searchRadiusLDU) continue;

        const rotationPenalty =
          currentQuaternion.angleTo(aligned.rotation) * 6;
        const priorityCost =
          (source.connector.priority + targetConnector.priority) * 0.75;
        const hybridPenalty = compatibility.hybrid ? 3 : 0;
        const effectiveConnectorDistance =
          compatibility.joint === 'cylindrical'
            ? Math.min(connectorDistanceLDU, 8)
            : connectorDistanceLDU;
        const cost =
          cursorDistanceLDU +
          effectiveConnectorDistance * 0.35 +
          rotationPenalty +
          priorityCost +
          hybridPenalty;

        if (best && cost >= best.cost) continue;

        best = {
          cost,
          result: {
            kind: 'connector',
            position: aligned.position,
            rotation: new THREE.Euler().setFromQuaternion(aligned.rotation, 'XYZ'),
            distanceLDU: connectorDistanceLDU,
            targetBrickId: targetBrick.instanceId,
            sourceConnector: source.connector,
            targetConnector,
            targetWorldPosition: targetWorld.position.clone(),
            targetWorldNormal: targetWorld.normal.clone(),
            seatOffsetLDU: 0,
            hybrid: compatibility.hybrid,
            joint: compatibility.joint,
          },
        };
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
    case 'duplo_train_pin':
      return 0x22c55e;
    case 'anti_stud':
    case 'duplo_anti_stud':
    case 'duplo_train_socket':
      return 0x3b82f6;
    case 'technic_hole':
    case 'technic_pin':
    case 'axle':
    case 'axle_hole':
      return 0x06b6d4;
    case 'bar':
      return 0xfacc15;
    case 'clip':
      return 0xf97316;
    case 'bar_hole':
      return 0xd946ef;
    case 'towball':
    case 'towball_socket':
    case 'large_ball':
    case 'large_ball_socket':
    case 'hinge_socket':
    case 'hinge_plug':
    case 'wheel_pin':
    case 'wheel_hole':
      return 0xffffff;
    default:
      if (kind.startsWith('minifig_')) return 0xa855f7;
      return 0xe4e4e7;
  }
}
