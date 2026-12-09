import * as THREE from 'three';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';
import { LDrawConditionalLineMaterial } from 'three/addons/materials/LDrawConditionalLineMaterial.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { LDRAW_COLORS, getLDrawColor } from './colors';
import {
  LDU_SCALE,
  PLATE_HEIGHT,
  STUD_HEIGHT,
  STUD_SPACING,
  createBrickMesh,
} from './proceduralBricks';
import {
  getPartDefinitionOrFallback,
  syncPartDimensionsFromMeasurement,
} from './partsCatalogService';
import { DUPLO_PITCH, detectSystemScale } from './connectorRegistry';
import type { LegoSystemScale } from '../types/lego';
import {
  applyTexmapUVs,
  attachLDrawFileMap,
  configureLDrawLoader,
  enableTexmapAlphaCompositing,
  getLDrawAssetUrl,
  getTexmapRecordByCode,
  installPreloadedFiles,
  preloadLDrawPart,
  registerTexmapMaterials,
  resolveTexmapBaseColor,
} from './ldrawLibrary';

let cachedLoader: LDrawLoader | null = null;
let loaderReadyPromise: Promise<LDrawLoader> | null = null;
let thumbnailLoader: LDrawLoader | null = null;
let thumbnailLoaderReadyPromise: Promise<LDrawLoader> | null = null;

const MAX_RAW_GEOMETRY_CACHE_ENTRIES = 96;
const MAX_UNIFIED_PART_CACHE_ENTRIES = 160;
const MAX_THUMBNAIL_RAW_CACHE_ENTRIES = 16;

// Cache de geometrias brutas carregadas dos arquivos .dat/.ldr (compartilhado entre motores)
const rawGeometryCache = new Map<string, THREE.Group>();

// Cache de instâncias completas prontas para a cena (chave: partId_color_engine_wireframe)
const unifiedPartCache = new Map<string, THREE.Group>();

// Cache de geometria leve (sem smooth normals) usada exclusivamente pelas miniaturas.
const thumbnailRawGeometryCache = new Map<string, THREE.Group>();

// Cache de materiais físicos do ABS Studio
const absMaterialCache = new Map<string, THREE.MeshPhysicalMaterial>();
const edgeMaterialCache = new Map<string, THREE.LineBasicMaterial>();
const outlineGeometryCache = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry>();
const texmapColorMaterialCache = new Map<string, THREE.Material>();

function registerEdgeMaterialPair(
  loader: LDrawLoader,
  material: THREE.Material,
  code: string
): void {
  const color = getLDrawColor(Number(code));
  const isTransparent = color.isTrans || color.category === 'transparent';
  const edgeHex = color.edgeHex || '#333333';

  const edgeMaterial = new THREE.LineBasicMaterial({
    color: new THREE.Color(edgeHex),
    transparent: isTransparent,
    opacity: isTransparent ? 0.75 : 1,
    depthWrite: !isTransparent,
  });
  edgeMaterial.userData = { code };

  const conditionalMaterial = new LDrawConditionalLineMaterial({
    color: new THREE.Color(edgeHex),
    transparent: isTransparent,
    opacity: isTransparent ? 0.75 : 1,
    depthWrite: !isTransparent,
    // A tipagem do addon não declara `color`, embora o shader o aceite.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  conditionalMaterial.userData = { code };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loaderAny = loader as any;
  (loaderAny.edgeMaterialCache as WeakMap<THREE.Material, THREE.Material>).set(
    material,
    edgeMaterial
  );
  (loaderAny.conditionalEdgeMaterialCache as WeakMap<
    THREE.Material,
    THREE.Material
  >).set(edgeMaterial, conditionalMaterial);
}

function initializeLDrawLoader(loader: LDrawLoader, smoothNormals: boolean): LDrawLoader {
  loader.setConditionalLineMaterial(LDrawConditionalLineMaterial);
  loader.addDefaultMaterials();
  loader.smoothNormals = smoothNormals;

  // Usa ${import.meta.env.BASE_URL}ldraw/ (localhost e subpasta do GitHub Pages)
  // e força todos os fetches internos do loader para lowercase.
  configureLDrawLoader(loader);

  // 1. Pré-popular biblioteca com todas as cores oficiais LDraw.
  for (const color of LDRAW_COLORS) {
    const code = String(color.code);
    const isTrans = color.isTrans || color.category === 'transparent';
    const isMetal = color.category === 'metallic';

    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(color.hex),
      roughness: isTrans ? 0.08 : 0.35,
      metalness: isMetal ? 0.75 : 0.04,
      transparent: isTrans,
      opacity: isTrans ? 0.75 : 1.0,
    });
    material.userData = { code };
    material.name = color.name;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (loader as any).addMaterial(material);

    // addMaterial ignora duplicatas, então sempre registramos as arestas
    // do material efetivamente presente na biblioteca.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const libraryMaterial = (loader as any).materialLibrary[code] as
      | THREE.Material
      | undefined;
    if (libraryMaterial) {
      registerEdgeMaterialPair(loader, libraryMaterial, code);
    }
  }

  // 2. Materiais meta 16 (Main_Colour) e 24 (Edge_Colour), usados como
  // passthrough até o material pass final.
  for (const code of ['16', '24']) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const material = (loader as any).materialLibrary[code] as THREE.Material | undefined;
    if (material) registerEdgeMaterialPair(loader, material, code);
  }

  // 3. O material 16 padrão do loader é rosa de depuração; usamos o vermelho
  // oficial apenas como fallback visual caso algum fluxo não aplique a cor.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mainMaterial = (loader as any).materialLibrary?.['16'];
  if (mainMaterial?.color) {
    mainMaterial.color.set('#C91A09');
  }

  return loader;
}

/**
 * Obtém ou inicializa o LDrawLoader configurado com materiais condicionais,
 * diretivas do LDConfig.ldr e caminho oficial da biblioteca LDraw (/ldraw/).
 */
export function getInitializedLDrawLoader(): LDrawLoader {
  if (cachedLoader) return cachedLoader;

  const loader = initializeLDrawLoader(new LDrawLoader(), true);
  loaderReadyPromise = attachLDrawFileMap(loader).then(() => loader);

  cachedLoader = loader;
  return loader;
}

async function getReadyLDrawLoader(): Promise<LDrawLoader> {
  const loader = getInitializedLDrawLoader();
  if (!loaderReadyPromise) {
    loaderReadyPromise = attachLDrawFileMap(loader).then(() => loader);
  }
  return loaderReadyPromise;
}

/**
 * Loader dedicado às miniaturas: geometria sem smooth normals, separada do
 * cache do loader principal para nunca degradar a viewport.
 */
function getInitializedThumbnailLoader(): LDrawLoader {
  if (thumbnailLoader) return thumbnailLoader;

  const loader = initializeLDrawLoader(new LDrawLoader(), false);
  thumbnailLoaderReadyPromise = attachLDrawFileMap(loader).then(() => loader);
  thumbnailLoader = loader;
  return loader;
}

async function getReadyThumbnailLoader(): Promise<LDrawLoader> {
  getInitializedThumbnailLoader();
  if (!thumbnailLoaderReadyPromise) {
    thumbnailLoaderReadyPromise = attachLDrawFileMap(getInitializedThumbnailLoader()).then(
      () => getInitializedThumbnailLoader()
    );
  }
  return thumbnailLoaderReadyPromise;
}

function touchCacheEntry<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function disposeGroupGeometries(root: THREE.Object3D): void {
  root.traverse((child) => {
    const geometry = (child as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
    if (geometry) geometry.dispose();
  });
}

function trimCache<K, V>(
  map: Map<K, V>,
  maxEntries: number,
  dispose: (value: V) => void
): void {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    const value = map.get(oldestKey);
    map.delete(oldestKey);
    if (value !== undefined) dispose(value);
  }
}

const MAIN_COLOUR_CODE = '16';
const MAIN_EDGE_COLOUR_CODE = '24';

function isMainColourCode(code: string): boolean {
  return code === MAIN_COLOUR_CODE || code === MAIN_EDGE_COLOUR_CODE;
}

function resolveColorCode(code: string, defaultColorCode: number): number {
  if (isMainColourCode(code)) return defaultColorCode;

  const numeric = Number(code);
  if (!Number.isFinite(numeric)) return defaultColorCode;
  return numeric;
}

function createSolidABSColorMaterial(
  code: string,
  defaultColorCode: number,
  wireframe: boolean
): THREE.MeshPhysicalMaterial {
  const resolvedCode = resolveColorCode(code, defaultColorCode);
  const cacheKey = `solid_${resolvedCode}_${wireframe}`;

  const cached = absMaterialCache.get(cacheKey);
  if (cached) return cached;

  const ldrawColor = getLDrawColor(resolvedCode);
  const isTransparent = ldrawColor.isTrans || ldrawColor.category === 'transparent';
  const isMetallic = ldrawColor.category === 'metallic';

  const material = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(ldrawColor.hex),
    roughness: isTransparent ? 0.08 : 0.22,
    metalness: isMetallic ? 0.75 : 0.02,
    clearcoat: 0.35,
    clearcoatRoughness: 0.15,
    ior: 1.54,
    reflectivity: 0.5,
    transmission: isTransparent ? 0.85 : 0.0,
    opacity: isTransparent ? 0.75 : 1.0,
    transparent: isTransparent,
    wireframe,
    side: THREE.DoubleSide,
  });
  material.name = `ABS ${ldrawColor.name}`;
  material.userData = {
    code: String(resolvedCode),
    sourceColorCode: code,
    isMainColor: isMainColourCode(code),
  };

  absMaterialCache.set(cacheKey, material);
  return material;
}

function createTexmapABSColorMaterial(
  texmapCode: string,
  defaultColorCode: number,
  wireframe: boolean
): THREE.MeshPhysicalMaterial | null {
  const record = getTexmapRecordByCode(texmapCode);
  if (!record) return null;

  const baseColor = resolveTexmapBaseColor(record, defaultColorCode);
  const cacheKey = `texmap_${texmapCode}_${baseColor.colorCode}_${wireframe}`;
  const cached = absMaterialCache.get(cacheKey);
  if (cached) return cached;

  const ldrawColor = getLDrawColor(baseColor.colorCode);
  const isTransparent = ldrawColor.isTrans || ldrawColor.category === 'transparent';

  const material = new THREE.MeshPhysicalMaterial({
    // O mapa TEXMAP é composto sobre a cor da peça pelo canal alpha
    // (pixels opacos mantêm a estampa original; pixels transparentes
    // revelam o plástico na cor selecionada).
    color: new THREE.Color(ldrawColor.hex),
    map: record.texture,
    roughness: 0.32,
    metalness: 0.02,
    clearcoat: 0.25,
    clearcoatRoughness: 0.2,
    ior: 1.54,
    transmission: isTransparent ? 0.6 : 0.0,
    opacity: isTransparent ? 0.75 : 1.0,
    transparent: isTransparent,
    depthWrite: !isTransparent,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    wireframe,
    side: THREE.DoubleSide,
  });
  enableTexmapAlphaCompositing(material);
  material.name = `ABS TEXMAP ${record.imageName}`;
  material.userData = {
    code: texmapCode,
    sourceColorCode: record.sourceColorCode,
    isMainColor: baseColor.isMainColor,
    texmapCode,
    texmapImage: record.imagePath,
  };

  absMaterialCache.set(cacheKey, material);
  return material;
}

function resolveABSMaterial(
  entry: THREE.Material | string,
  defaultColorCode: number,
  wireframe: boolean
): THREE.Material {
  if (typeof entry !== 'string') {
    const texmapCode = entry.userData?.texmapCode;
    if (texmapCode) {
      const texmapMaterial = createTexmapABSColorMaterial(
        String(texmapCode),
        defaultColorCode,
        wireframe
      );
      if (texmapMaterial) return texmapMaterial;
    }

    // Materiais já resolvidos com mapa (ex.: texturas de fluxos legados)
    // são preservados para não perder a estampa.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((entry as any)?.map) return entry;
    const code = entry?.userData?.code;
    if (code === undefined || code === null) return entry;
    entry = String(code);
  }

  const texmapMaterial = createTexmapABSColorMaterial(entry, defaultColorCode, wireframe);
  if (texmapMaterial) return texmapMaterial;

  const directColor = entry.match(/^0x2([0-9a-f]{6})$/i);
  if (directColor) {
    const cacheKey = `direct_${directColor[1]}_${wireframe}`;
    const cached = absMaterialCache.get(cacheKey);
    if (cached) return cached;

    const material = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(`#${directColor[1]}`),
      roughness: 0.25,
      metalness: 0.02,
      clearcoat: 0.3,
      clearcoatRoughness: 0.2,
      ior: 1.54,
      wireframe,
      side: THREE.DoubleSide,
    });
    material.userData = { code: entry };
    absMaterialCache.set(cacheKey, material);
    return material;
  }

  return createSolidABSColorMaterial(entry, defaultColorCode, wireframe);
}

function getOutlineMaterial(colorCode: number): THREE.LineBasicMaterial {
  const ldrawColor = getLDrawColor(colorCode);
  const isTransparent = ldrawColor.isTrans || ldrawColor.category === 'transparent';
  const cacheKey = `outline_${colorCode}_${isTransparent}`;

  const cached = edgeMaterialCache.get(cacheKey);
  if (cached) return cached;

  const material = new THREE.LineBasicMaterial({
    color: new THREE.Color(ldrawColor.edgeHex || '#1b1b1b'),
    transparent: isTransparent,
    opacity: isTransparent ? 0.55 : 1,
    depthWrite: !isTransparent,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  material.name = `Contorno ABS ${ldrawColor.name}`;

  edgeMaterialCache.set(cacheKey, material);
  return material;
}

/**
 * Constrói as arestas de contorno do ABS Studio.
 *
 * `THREE.EdgesGeometry` também emite toda aresta de borda (face sem vizinha),
 * o que desenha costuras internas entre subpeças LDraw que não compartilham
 * vértices exatos — por exemplo as duas metades TEXMAP da cabeça 3626cpx0 e
 * os anéis da coroa. Aqui só mantemos arestas com duas faces adjacentes e
 * ângulo diedral acima do limite, preservando o contorno real (studs, topo,
 * laterais) sem os arcos fantasma.
 */
function createStudioOutlineGeometry(
  geometry: THREE.BufferGeometry,
  thresholdDeg = 20,
  epsilon = 1e-3
): THREE.BufferGeometry {
  const outline = new THREE.BufferGeometry();
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!position) return outline;

  const index = geometry.getIndex();
  const triangleCount = index ? index.count / 3 : position.count / 3;
  const thresholdCos = Math.cos((thresholdDeg * Math.PI) / 180);

  interface EdgeInfo {
    ax: number;
    ay: number;
    az: number;
    bx: number;
    by: number;
    bz: number;
    nx: number;
    ny: number;
    nz: number;
    keep: boolean;
  }

  const edges = new Map<string, EdgeInfo>();
  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const normal = new THREE.Vector3();

  const readVertex = (vertex: number, out: THREE.Vector3) => {
    const i = index ? index.getX(vertex) : vertex;
    out.set(position.getX(i), position.getY(i), position.getZ(i));
  };

  const makeKey = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number) => {
    const k1 = `${Math.round(x1 / epsilon)},${Math.round(y1 / epsilon)},${Math.round(z1 / epsilon)}`;
    const k2 = `${Math.round(x2 / epsilon)},${Math.round(y2 / epsilon)},${Math.round(z2 / epsilon)}`;
    return k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
  };

  const registerEdge = (
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number
  ) => {
    const key = makeKey(x1, y1, z1, x2, y2, z2);
    const existing = edges.get(key);

    if (!existing) {
      edges.set(key, {
        ax: x1,
        ay: y1,
        az: z1,
        bx: x2,
        by: y2,
        bz: z2,
        nx: normal.x,
        ny: normal.y,
        nz: normal.z,
        keep: false,
      });
      return;
    }

    // Aresta compartilhada: só vira contorno se o diedro for acentuado.
    const dot = existing.nx * normal.x + existing.ny * normal.y + existing.nz * normal.z;
    if (dot < thresholdCos) existing.keep = true;
  };

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    readVertex(triangle * 3, vA);
    readVertex(triangle * 3 + 1, vB);
    readVertex(triangle * 3 + 2, vC);

    ab.subVectors(vB, vA);
    ac.subVectors(vC, vA);
    normal.crossVectors(ab, ac);
    const length = normal.length();
    if (length < 1e-12) continue; // triângulo degenerado
    normal.multiplyScalar(1 / length);

    registerEdge(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z);
    registerEdge(vB.x, vB.y, vB.z, vC.x, vC.y, vC.z);
    registerEdge(vC.x, vC.y, vC.z, vA.x, vA.y, vA.z);
  }

  const points: number[] = [];
  for (const edge of edges.values()) {
    if (!edge.keep) continue;
    points.push(edge.ax, edge.ay, edge.az, edge.bx, edge.by, edge.bz);
  }

  outline.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  return outline;
}

function getOutlineGeometry(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const cached = outlineGeometryCache.get(geometry);
  if (cached) return cached;

  // 30° preserva as quinas reais (90°) e os aros dos studs, mas descarta as
  // emendas de 22,5° das primitivas de toro de baixa resolução.
  const edges = createStudioOutlineGeometry(geometry, 30);
  outlineGeometryCache.set(geometry, edges);
  return edges;
}

function addStudioOutline(mesh: THREE.Mesh, colorCode: number): void {
  const hasOutline = mesh.children.some(
    (child) => (child as THREE.LineSegments).isLineSegments && child.userData.studioOutline
  );
  if (hasOutline) return;

  const edges = getOutlineGeometry(mesh.geometry as THREE.BufferGeometry);
  const position = edges.getAttribute('position');
  if (!position || position.count === 0) return;

  const outline = new THREE.LineSegments(edges, getOutlineMaterial(colorCode));
  outline.name = 'ABS_STUDIO_OUTLINE';
  outline.userData.studioOutline = true;
  outline.renderOrder = 2;
  outline.castShadow = false;
  outline.receiveShadow = false;
  // Contornos não devem interferir em raycast/seleção.
  outline.raycast = () => {};
  mesh.add(outline);
}

/**
 * Camada de Abstração PBR para o Motor ABS Studio:
 * Converte as geometrias extraídas do LDraw em materiais físicos PBR de plástico ABS
 * e adiciona contornos `EdgesGeometry` para dar definição visual às faces.
 */
export function applyABSStudioMaterials(
  group: THREE.Group,
  defaultColorCode: number,
  wireframe: boolean = false
): void {
  group.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const mesh = child as THREE.Mesh;
      const originalMaterial = Array.isArray(mesh.material)
        ? mesh.material
        : [mesh.material];
      const resolvedMaterials = originalMaterial.map((entry) =>
        resolveABSMaterial(entry, defaultColorCode, wireframe)
      );

      mesh.material = Array.isArray(mesh.material)
        ? resolvedMaterials
        : resolvedMaterials[0];
      mesh.castShadow = true;
      mesh.receiveShadow = true;

      if (mesh.geometry) {
        // LDraw gera triângulos não indexados com normais planas: cada faceta
        // do cilindro recebe uma normal própria e aparecem faixas/listras.
        // Suavizamos apenas dobras rasas (35°), mantendo quinas e studs vivos.
        mesh.geometry = toCreasedNormals(
          mesh.geometry.clone(),
          THREE.MathUtils.degToRad(35)
        );
      }

      addStudioOutline(mesh, defaultColorCode);
    } else if (
      (child as THREE.LineSegments).isLineSegments ||
      (child as THREE.Line).isLine
    ) {
      // Linhas condicionais nativas do LDraw não são exibidas no ABS Studio.
      child.userData.nativeLDrawLine = true;
      child.visible = false;
    }
  });

  applyTexmapUVs(group);
}

function cloneTexmapMaterialForColor(
  material: THREE.Material,
  colorCode: number
): THREE.Material {
  const texmapCode = material.userData?.texmapCode as string | undefined;
  const sourceColorCode = material.userData?.sourceColorCode as string | undefined;
  const sourceIsMainColor =
    sourceColorCode === undefined ||
    sourceColorCode === MAIN_COLOUR_CODE ||
    sourceColorCode === MAIN_EDGE_COLOUR_CODE;
  const parsedSourceColor = Number(sourceColorCode);
  const baseColorCode =
    sourceIsMainColor || !Number.isFinite(parsedSourceColor)
      ? colorCode
      : parsedSourceColor;

  // Alguns fluxos preservam o mapa sem o código TEXMAP no userData. Nesse
  // caso a chave inclui a identidade do material/mapa para não compartilhar
  // a estampa errada entre peças diferentes.
  const mapUuid = (material as THREE.MeshStandardMaterial).map?.uuid ?? 'nomap';
  const cacheKey = texmapCode
    ? `${texmapCode}_${baseColorCode}`
    : `${material.uuid}_${mapUuid}_${baseColorCode}`;

  const cached = texmapColorMaterialCache.get(cacheKey);
  if (cached) return cached;

  const clone = material.clone();
  const ldrawColor = getLDrawColor(baseColorCode);
  const isTransparent = ldrawColor.isTrans || ldrawColor.category === 'transparent';

  if ('color' in clone && clone.color instanceof THREE.Color) {
    // A estampa é composta sobre a cor da peça respeitando o alpha do PNG.
    clone.color.set(ldrawColor.hex);
  }
  clone.transparent = isTransparent;
  clone.alphaTest = 0;
  clone.depthWrite = !isTransparent;
  clone.opacity = isTransparent ? 0.75 : 1.0;
  clone.polygonOffset = true;
  clone.polygonOffsetFactor = -1;
  clone.polygonOffsetUnits = -1;
  clone.userData = { ...material.userData, texmapComposite: false };
  enableTexmapAlphaCompositing(clone);
  clone.needsUpdate = true;

  texmapColorMaterialCache.set(cacheKey, clone);
  return clone;
}

/**
 * Camada de Abstração para o LDraw Loader:
 * Aplica os materiais nativos oficiais do parser LDraw com linhas condicionais,
 * preservando as texturas !TEXMAP e resolvendo a cor principal uma única vez.
 */
export function applyLDrawNativeMaterials(
  group: THREE.Group,
  colorCode: number,
  wireframe: boolean = false
): void {
  const loader = getInitializedLDrawLoader();

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (loader as any).applyMaterialsToMesh(
      group,
      String(colorCode),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (loader as any).materialLibrary,
      true
    );
  } catch (err) {
    console.error('[LDraw Loader] Falha ao aplicar materiais nativos:', err);
    throw err;
  }

  group.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const mesh = child as THREE.Mesh;
      mesh.castShadow = true;
      mesh.receiveShadow = true;

      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const resolved = materials.map((material) => {
        if (!material) return material;
        const hasTextureMap = Boolean(
          (material as THREE.MeshStandardMaterial).map
        );
        if (material.userData?.texmapCode || hasTextureMap) {
          return cloneTexmapMaterialForColor(material, colorCode);
        }
        return material;
      });
      mesh.material = Array.isArray(mesh.material) ? resolved : resolved[0];

      if (wireframe) {
        const finalMaterials = Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material];
        for (const material of finalMaterials) {
          if ('wireframe' in material) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (material as any).wireframe = true;
          }
        }
      }
    }
  });

  applyTexmapUVs(group);
}

export function applyLDrawMaterialColorPolicy(
  group: THREE.Group,
  colorCode: number,
  engineMode: 'procedural' | 'ldraw',
  wireframe: boolean = false
): void {
  if (engineMode === 'procedural') {
    applyABSStudioMaterials(group, colorCode, wireframe);
  } else {
    applyLDrawNativeMaterials(group, colorCode, wireframe);
  }
}

interface MeasuredDimensions {
  x: number;
  y: number;
  z: number;
  studsX: number;
  studsZ: number;
  heightPlates: number;
}

function measureGroup(
  group: THREE.Object3D,
  hasStuds: boolean,
  systemScale: LegoSystemScale
): MeasuredDimensions {
  // A medição ocorre após a conversão para o espaço do Blocchi (Y para cima
  // e escala LDU_SCALE), antes do grupo ser posicionado na cena.
  const box = new THREE.Box3().setFromObject(group);
  const size = box.getSize(new THREE.Vector3());
  const pitch = systemScale === 'duplo' ? DUPLO_PITCH * LDU_SCALE : STUD_SPACING;

  const bodyHeight = Math.max(0, size.y - (hasStuds ? STUD_HEIGHT : 0));

  return {
    x: size.x,
    y: size.y,
    z: size.z,
    studsX: Math.max(1, Math.round(size.x / pitch)),
    studsZ: Math.max(1, Math.round(size.z / pitch)),
    heightPlates: Math.max(0.5, Math.round((bodyHeight / PLATE_HEIGHT) * 100) / 100),
  };
}

function attributeHasOnlyFiniteValues(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined
): boolean {
  if (!attribute) return false;

  const array = attribute.array as ArrayLike<number>;
  if (!array || array.length === 0) return false;

  for (let i = 0; i < array.length; i++) {
    if (!Number.isFinite(array[i])) return false;
  }
  return true;
}

/**
 * Remove malhas com atributos NaN/Infinity ou geometria vazia antes que a
 * geometria chegue à cena, ao frustum culling ou ao cálculo de bounding box.
 * Falha explicitamente quando a peça inteira é inválida.
 */
export function sanitizeLoadedGroupGeometry(group: THREE.Object3D, partId: string): void {
  let validMeshCount = 0;
  const invalidObjects: THREE.Object3D[] = [];

  group.traverse((child) => {
    const geometry = (child as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
    if (!geometry) return;

    const position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal');

    if (
      !position ||
      position.count === 0 ||
      !attributeHasOnlyFiniteValues(position) ||
      (normal !== undefined && !attributeHasOnlyFiniteValues(normal))
    ) {
      invalidObjects.push(child);
      return;
    }

    if ((child as THREE.Mesh).isMesh) validMeshCount++;
  });

  for (const invalid of invalidObjects) {
    invalid.removeFromParent();
  }

  if (validMeshCount === 0) {
    throw new Error(
      `[LDraw] A peça "${partId}" não possui nenhuma malha com geometria finita e renderizável.`
    );
  }

  group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(group);
  const bounds = [
    box.min.x,
    box.min.y,
    box.min.z,
    box.max.x,
    box.max.y,
    box.max.z,
  ];

  if (box.isEmpty() || bounds.some((value) => !Number.isFinite(value))) {
    throw new Error(
      `[LDraw] A peça "${partId}" produziu um bounding box inválido (NaN/Infinity).`
    );
  }
}

/**
 * Finaliza o THREE.Group com o sistema de coordenadas e escala universais do Blocchi 3D.
 * A base da malha real é alinhada a Y = 0 e as dimensões medidas são anexadas
 * ao userData para validação de snap/bounding box.
 */
function finalizeLoadedGroup(
  group: THREE.Group,
  partId: string,
  colorCode: number,
  engineMode: 'procedural' | 'ldraw',
  hasStuds: boolean
): THREE.Group {
  sanitizeLoadedGroupGeometry(group, partId);

  const wrapper = new THREE.Group();
  wrapper.name = `${engineMode}_${partId}_${colorCode}`;

  // No padrão LDraw, -Y é para cima. Invertemos Y e aplicamos a escala oficial.
  group.rotation.x = Math.PI;
  group.scale.set(LDU_SCALE, LDU_SCALE, LDU_SCALE);

  group.updateMatrixWorld(true);
  const bbox = new THREE.Box3().setFromObject(group);

  // Pivot vertical: base da geometria real em Y = 0.
  if (isFinite(bbox.min.y)) {
    group.position.y = -bbox.min.y;
  }

  const partDef = getPartDefinitionOrFallback(partId);
  const systemScale = detectSystemScale(partDef);
  const measured = measureGroup(group, hasStuds, systemScale);
  syncPartDimensionsFromMeasurement(partId, measured, systemScale);

  wrapper.add(group);
  wrapper.userData = {
    partId,
    colorCode,
    engineMode,
    isLDrawNative: engineMode === 'ldraw',
    measured,
  };

  return wrapper;
}

let parseQueue: Promise<void> = Promise.resolve();

function serializeParse<T>(task: () => Promise<T>): Promise<T> {
  const result = parseQueue.then(task, task);
  parseQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/**
 * Carrega a geometria bruta do arquivo LDraw (.dat ou .ldr), com
 * pré-carregamento recursivo de dependências e texturas.
 */
async function fetchRawLDrawGeometry(cleanId: string): Promise<THREE.Group> {
  const key = cleanId.toLowerCase();
  const cached = touchCacheEntry(rawGeometryCache, key);
  if (cached) {
    return cached.clone(true);
  }

  const loader = await getReadyLDrawLoader();
  const preload = await preloadLDrawPart(cleanId);

  let group: THREE.Group;
  try {
    group = await serializeParse(async () => {
      registerTexmapMaterials(loader, preload.texmaps.values());
      installPreloadedFiles(loader, preload.files);

      // Parse interno: evita o material pass prematuro do `load()` e preserva
      // os códigos de cor para aplicar a cor escolhida depois.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (loader as any).partsCache.parseModel(preload.rootText) as Promise<THREE.Group>;
    });
  } catch (error) {
    throw new Error(
      `[LDraw] O parser falhou ao montar a árvore da peça "${cleanId}" ` +
        `(arquivo raiz: "${preload.rootPath}", URL: "${getLDrawAssetUrl(preload.rootPath)}", ` +
        `${preload.files.size} arquivos carregados).`,
      { cause: error }
    );
  }

  if (!group || group.children.length === 0) {
    throw new Error(
      `[LDraw] A peça "${cleanId}" foi encontrada em "${preload.rootPath}" ` +
        `(URL: "${getLDrawAssetUrl(preload.rootPath)}"), ` +
        'mas não produziu geometria renderizável.'
    );
  }

  rawGeometryCache.set(key, group.clone(true));
  trimCache(rawGeometryCache, MAX_RAW_GEOMETRY_CACHE_ENTRIES, disposeGroupGeometries);
  return group;
}

async function fetchThumbnailRawGeometry(cleanId: string): Promise<THREE.Group> {
  const key = cleanId.toLowerCase();

  const thumbnailCached = touchCacheEntry(thumbnailRawGeometryCache, key);
  if (thumbnailCached) {
    return thumbnailCached.clone(true);
  }

  const sceneCached = touchCacheEntry(rawGeometryCache, key);
  if (sceneCached) {
    return sceneCached.clone(true);
  }

  const loader = await getReadyThumbnailLoader();
  const preload = await preloadLDrawPart(cleanId);

  let group: THREE.Group;
  try {
    group = await serializeParse(async () => {
      registerTexmapMaterials(loader, preload.texmaps.values());
      installPreloadedFiles(loader, preload.files);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (loader as any).partsCache.parseModel(preload.rootText) as Promise<THREE.Group>;
    });
  } catch (error) {
    throw new Error(
      `[LDraw] O parser de miniaturas falhou ao montar a peça "${cleanId}" ` +
        `(arquivo raiz: "${preload.rootPath}").`,
      { cause: error }
    );
  }

  if (!group || group.children.length === 0) {
    throw new Error(
      `[LDraw] A peça "${cleanId}" não produziu geometria renderizável para a miniatura.`
    );
  }

  thumbnailRawGeometryCache.set(key, group.clone(true));
  trimCache(
    thumbnailRawGeometryCache,
    MAX_THUMBNAIL_RAW_CACHE_ENTRIES,
    disposeGroupGeometries
  );
  return group;
}

function getThumbnailMaterial(
  cache: Map<number, THREE.MeshStandardMaterial>,
  colorCode: number
): THREE.MeshStandardMaterial {
  const cached = cache.get(colorCode);
  if (cached) return cached;

  const color = getLDrawColor(colorCode);
  const isTransparent = Boolean(color.isTrans || color.category === 'transparent');
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(color.hex),
    roughness: 0.45,
    metalness: color.category === 'metallic' ? 0.6 : 0.05,
    transparent: isTransparent,
    opacity: isTransparent ? 0.75 : 1,
    side: THREE.DoubleSide,
  });
  material.userData.thumbnailOwned = true;
  cache.set(colorCode, material);
  return material;
}

/**
 * Pipeline leve exclusivo para miniaturas: sem smooth normals, sem
 * LineSegments/linhas condicionais, sem outlines de estúdio e sem o extrator
 * recursivo de conectores de snap.
 */
export async function loadPartThumbnailModel(
  partId: string,
  colorCode: number
): Promise<{ group: THREE.Group; dispose: () => void }> {
  const cleanId = partId.replace(/\.dat$/i, '').trim();
  const prepared = await fetchThumbnailRawGeometry(cleanId);
  sanitizeLoadedGroupGeometry(prepared, cleanId);

  const ownedMaterials = new Map<number, THREE.MeshStandardMaterial>();
  const linesToRemove: THREE.Object3D[] = [];

  prepared.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const mesh = child as THREE.Mesh;
      const sourceMaterial = Array.isArray(mesh.material)
        ? mesh.material[0]
        : mesh.material;
      const rawCode = Number(
        sourceMaterial?.userData?.code ?? sourceMaterial?.userData?.sourceColorCode
      );
      const resolvedCode =
        Number.isFinite(rawCode) && rawCode !== 16 && rawCode !== 24
          ? rawCode
          : colorCode;

      mesh.material = getThumbnailMaterial(ownedMaterials, resolvedCode);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
    } else if (
      (child as THREE.LineSegments).isLineSegments ||
      (child as THREE.Line).isLine
    ) {
      linesToRemove.push(child);
    }
  });

  for (const line of linesToRemove) {
    line.removeFromParent();
  }

  const group = new THREE.Group();
  group.rotation.x = Math.PI;
  group.scale.set(LDU_SCALE, LDU_SCALE, LDU_SCALE);
  group.add(prepared);

  return {
    group,
    dispose: () => {
      for (const material of ownedMaterials.values()) material.dispose();
    },
  };
}

/**
 * Camada de Abstração Unificada de Peças (Unified Mesh & Material Layer):
 * Carrega a geometria autêntica dos arquivos LDraw (.dat/.ldr) e aplica
 * consistentemente os materiais físicos PBR (ABS Studio) ou nativos (LDraw),
 * com pivot em Y = 0. Falhas são propagadas — nunca há cubo genérico.
 */
export async function loadUnifiedBrick(
  partId: string,
  colorCode: number = 4,
  engineMode: 'procedural' | 'ldraw' = 'procedural',
  wireframe: boolean = false
): Promise<THREE.Group> {
  const cleanId = partId.replace(/\.dat$/i, '').trim();
  const cacheKey = `${cleanId}_${colorCode}_${engineMode}_${wireframe}`.toLowerCase();

  // 1. Reutilização instantânea de cache em memória
  const cached = touchCacheEntry(unifiedPartCache, cacheKey);
  if (cached) {
    return cached.clone(true);
  }

  const partDef = getPartDefinitionOrFallback(cleanId);

  // 2. Peças flexíveis (mangueiras e correntes) continuam procedurais.
  if (partDef.isFlexible) {
    const flexMesh = createBrickMesh(partDef, colorCode, wireframe);
    if (engineMode === 'procedural') {
      applyABSStudioMaterials(flexMesh, colorCode, wireframe);
    }
    const finalized = finalizeLoadedGroup(
      flexMesh,
      cleanId,
      colorCode,
      engineMode,
      partDef.hasStuds
    );
    unifiedPartCache.set(cacheKey, finalized);
    trimCache(unifiedPartCache, MAX_UNIFIED_PART_CACHE_ENTRIES, disposeGroupGeometries);
    return finalized.clone(true);
  }

  // 3. Carregar e interpretar a geometria real do LDraw.
  try {
    const rawGroup = await fetchRawLDrawGeometry(cleanId);

    applyLDrawMaterialColorPolicy(rawGroup, colorCode, engineMode, wireframe);

    const finalized = finalizeLoadedGroup(
      rawGroup,
      cleanId,
      colorCode,
      engineMode,
      partDef.hasStuds
    );
    unifiedPartCache.set(cacheKey, finalized);
    trimCache(unifiedPartCache, MAX_UNIFIED_PART_CACHE_ENTRIES, disposeGroupGeometries);
    return finalized.clone(true);
  } catch (error) {
    console.error(
      `[Blocchi 3D] Falha ao carregar a peça LDraw "${cleanId}" ` +
        `(cor ${colorCode}, motor ${engineMode}). A peça será omitida da cena.`,
      error
    );
    throw error instanceof Error
      ? error
      : new Error(`[LDraw] Falha desconhecida ao carregar "${cleanId}".`);
  }
}

/**
 * Função de retrocompatibilidade para componentes legados que chamavam loadLDrawPart.
 */
export async function loadLDrawPart(
  partId: string,
  colorCode: number = 4
): Promise<THREE.Group> {
  return loadUnifiedBrick(partId, colorCode, 'ldraw');
}
