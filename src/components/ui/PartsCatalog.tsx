import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Search, Plus, ChevronDown, MousePointerClick, Database } from 'lucide-react';
import { getPartsCatalog, comparePartsByRelevance } from '../../ldraw/partsCatalogService';
import { LEGO_PARTS_CATALOG } from '../../ldraw/partsData';
import { PartThumbnail } from './PartThumbnail';
import {
  cancelAllPendingPartThumbnails,
  pauseThumbnailQueue,
  resumeThumbnailQueue,
} from '../../ldraw/partThumbnailRenderer';
import type { LegoPartDefinition, PartsCatalogUiState } from '../../types/lego';

interface PartsCatalogProps {
  onAddPart: (part: LegoPartDefinition) => void;
  activeColorCode: number;
  activeColorHex: string;
  placingPartId?: string | null;
  catalogState: PartsCatalogUiState;
  onCatalogStateChange: (patch: Partial<PartsCatalogUiState>) => void;
  isActive?: boolean;
}

/**
 * Taxonomia oficial rigorosa das 63 categorias oficiais do ecossistema LDraw
 * (excluindo explicitamente "Other Compatible Products")
 */
const CATEGORIES_LIST: Array<{ key: string; label: string; icon: string }> = [
  { key: 'Todos', label: 'Todas as Categorias', icon: '📂' },
  { key: 'Animals And Accessories For Animals', label: 'Animals And Accessories For Animals', icon: '🐾' },
  { key: 'Beams', label: 'Beams', icon: '⚙️' },
  { key: 'Beams - Ball & Ball Cup', label: 'Beams - Ball & Ball Cup', icon: '⚙️' },
  { key: 'Beams - Half', label: 'Beams - Half', icon: '⚙️' },
  { key: 'Beams - Half - Special', label: 'Beams - Half - Special', icon: '⚙️' },
  { key: 'Beams - Panels', label: 'Beams - Panels', icon: '⚙️' },
  { key: 'Beams - Special', label: 'Beams - Special', icon: '⚙️' },
  { key: 'Bricks', label: 'Bricks', icon: '🧱' },
  { key: 'Bricks - Bows', label: 'Bricks - Bows', icon: '🧱' },
  { key: 'Bricks - Sloping', label: 'Bricks - Sloping', icon: '📐' },
  { key: 'Bricks - Special', label: 'Bricks - Special', icon: '🧱' },
  { key: 'Bricks - Special - Angles', label: 'Bricks - Special - Angles', icon: '📐' },
  { key: 'Bricks - Special - Bows', label: 'Bricks - Special - Bows', icon: '🧱' },
  { key: 'Bricks - Special - Circles', label: 'Bricks - Special - Circles', icon: '⚪' },
  { key: 'Bricks - Special - Ø4.85', label: 'Bricks - Special - Ø4.85', icon: '⚙️' },
  { key: 'Bricks - Special - Sloping', label: 'Bricks - Special - Sloping', icon: '📐' },
  { key: 'Connectors', label: 'Connectors', icon: '🔗' },
  { key: 'Construction', label: 'Construction', icon: '🏗️' },
  { key: 'Cranes And Scaffold', label: 'Cranes And Scaffold', icon: '🏗️' },
  { key: 'Decoration Elements', label: 'Decoration Elements', icon: '✨' },
  { key: 'Doors & Windows', label: 'Doors & Windows', icon: '🚪' },
  { key: 'Electric Parts', label: 'Electric Parts', icon: '⚡' },
  { key: 'Fences And Ladders', label: 'Fences And Ladders', icon: '🪜' },
  { key: 'Food Stuff', label: 'Food Stuff', icon: '🍎' },
  { key: 'Functionnal Elements', label: 'Functionnal Elements', icon: '🧲' },
  { key: 'Functionnal Elements - Gear Wheels And Racks', label: 'Functionnal Elements - Gear Wheels And Racks', icon: '⚙️' },
  { key: 'Interior', label: 'Interior', icon: '🪑' },
  { key: 'Minifigures', label: 'Minifigures', icon: '👤' },
  { key: 'Minifigures - Accessories', label: 'Minifigures - Accessories', icon: '🎒' },
  { key: 'Minifigures - Accessories In Hand', label: 'Minifigures - Accessories In Hand', icon: '🪄' },
  { key: 'Minifigures - Hairs', label: 'Minifigures - Hairs', icon: '💇' },
  { key: 'Minifigures - Head Clothing', label: 'Minifigures - Head Clothing', icon: '👒' },
  { key: 'Minifigures - Heads', label: 'Minifigures - Heads', icon: '😀' },
  { key: 'Minifigures - Lower Parts', label: 'Minifigures - Lower Parts', icon: '👖' },
  { key: 'Minifigures - Upper Parts', label: 'Minifigures - Upper Parts', icon: '👕' },
  { key: 'Minifigures - Weapons', label: 'Minifigures - Weapons', icon: '⚔️' },
  { key: 'Plants', label: 'Plants', icon: '🌿' },
  { key: 'Plates', label: 'Plates', icon: '🟩' },
  { key: 'Plates - Baseplates', label: 'Plates - Baseplates', icon: '🗺️' },
  { key: 'Plates - Flat Tiles', label: 'Plates - Flat Tiles', icon: '🟨' },
  { key: 'Plates - Special', label: 'Plates - Special', icon: '🟩' },
  { key: 'Plates - Special - Angles', label: 'Plates - Special - Angles', icon: '📐' },
  { key: 'Plates - Special - Circles', label: 'Plates - Special - Circles', icon: '⚪' },
  { key: 'Plates - Specials - Flat', label: 'Plates - Specials - Flat', icon: '🟨' },
  { key: 'Rubbers And Strings', label: 'Rubbers And Strings', icon: '🪢' },
  { key: 'Signs And Flags', label: 'Signs And Flags', icon: '🚩' },
  { key: 'Slides & Rails', label: 'Slides & Rails', icon: '🎢' },
  { key: 'Stickers', label: 'Stickers', icon: '🏷️' },
  { key: 'Support', label: 'Support', icon: '🏛️' },
  { key: 'Textiles', label: 'Textiles', icon: '🧵' },
  { key: 'Transportation - Aviation', label: 'Transportation - Aviation', icon: '✈️' },
  { key: 'Transportation - Boats', label: 'Transportation - Boats', icon: '⛵' },
  { key: 'Transportation - Trains', label: 'Transportation - Trains', icon: '🚂' },
  { key: 'Transportation - Vehicles', label: 'Transportation - Vehicles', icon: '🚗' },
  { key: 'Tubes', label: 'Tubes', icon: '🧪' },
  { key: 'Tyres And Rims - Ø3.2', label: 'Tyres And Rims - Ø3.2', icon: '🛞' },
  { key: 'Tyres And Rims - Ø4.85', label: 'Tyres And Rims - Ø4.85', icon: '🛞' },
  { key: 'Tyres And Rims - Special', label: 'Tyres And Rims - Special', icon: '🛞' },
  { key: 'Various Parts', label: 'Various Parts', icon: '📦' },
  { key: 'Wall & Roof Elements', label: 'Wall & Roof Elements', icon: '🏠' },
  { key: 'Wheel Based', label: 'Wheel Based', icon: '🏎️' },
  { key: 'Wheel Bases', label: 'Wheel Bases', icon: '🏎️' },
  { key: 'Windscreens And Cockpits', label: 'Windscreens And Cockpits', icon: '🪟' },
];

const ROW_HEIGHT = 104;
const CARD_HEIGHT = 96;
const LIST_PADDING = 12;
const OVERSCAN_ROWS = 6;

export const PartsCatalog: React.FC<PartsCatalogProps> = ({
  onAddPart,
  activeColorCode,
  activeColorHex,
  placingPartId = null,
  catalogState,
  onCatalogStateChange,
  isActive = true,
}) => {
  const [allParts, setAllParts] = useState<LegoPartDefinition[]>(() =>
    [...LEGO_PARTS_CATALOG].sort(comparePartsByRelevance)
  );
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [scrollTop, setScrollTop] = useState<number>(catalogState.scrollTop);
  const [viewportHeight, setViewportHeight] = useState<number>(480);
  const [catalogEpoch, setCatalogEpoch] = useState<number>(0);

  const listRef = useRef<HTMLDivElement>(null);

  const { searchQuery, selectedCategory } = catalogState;

  // Carregar índice oficial LDraw (parts.lst) sob demanda
  useEffect(() => {
    let isMounted = true;

    getPartsCatalog()
      .then((parts) => {
        if (isMounted && parts.length > 0) {
          setAllParts(parts);
        }
      })
      .catch((err) => {
        console.warn('Erro ao carregar catálogo completo LDraw, mantendo base inicial:', err);
      })
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  // Filtragem ultra-otimizada
  const filteredParts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allParts.filter((part) => {
      const matchesCategory =
        selectedCategory === 'Todos' || part.category === selectedCategory;
      if (!matchesCategory) return false;

      if (!q) return true;
      return (
        part.name.toLowerCase().includes(q) ||
        part.id.toLowerCase().includes(q) ||
        part.category.toLowerCase().includes(q) ||
        part.description.toLowerCase().includes(q)
      );
    });
  }, [allParts, selectedCategory, searchQuery]);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;

    const updateViewport = () => {
      setViewportHeight(node.clientHeight);
    };

    updateViewport();
    window.addEventListener('resize', updateViewport);

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateViewport) : null;
    observer?.observe(node);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateViewport);
    };
  }, []);

  // Restaura a rolagem persistida ao reativar a aba Peças.
  useEffect(() => {
    if (!isActive) return;
    const node = listRef.current;
    if (!node) return;
    node.scrollTop = catalogState.scrollTop;
    setScrollTop(catalogState.scrollTop);
  }, [isActive, catalogState.scrollTop]);

  // Trocar categoria ou busca sempre volta ao topo da lista.
  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    node.scrollTop = 0;
    setScrollTop(0);
  }, [selectedCategory, searchQuery]);

  useEffect(() => {
    if (isActive) {
      resumeThumbnailQueue();
      return;
    }

    pauseThumbnailQueue();
    cancelAllPendingPartThumbnails();

    const node = listRef.current;
    if (node) {
      onCatalogStateChange({ scrollTop: node.scrollTop });
    }
  }, [isActive, onCatalogStateChange]);

  useEffect(() => {
    const listNode = listRef.current;
    return () => {
      if (listNode) {
        onCatalogStateChange({ scrollTop: listNode.scrollTop });
      }
      cancelAllPendingPartThumbnails();
    };
  }, [onCatalogStateChange]);

  const handleSearchChange = useCallback(
    (val: string) => {
      cancelAllPendingPartThumbnails();
      setCatalogEpoch((epoch) => epoch + 1);
      onCatalogStateChange({ searchQuery: val, scrollTop: 0 });
    },
    [onCatalogStateChange]
  );

  const handleCategoryChange = useCallback(
    (cat: string) => {
      cancelAllPendingPartThumbnails();
      setCatalogEpoch((epoch) => epoch + 1);
      onCatalogStateChange({ selectedCategory: cat, scrollTop: 0 });
    },
    [onCatalogStateChange]
  );

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  const windowStart = Math.max(
    0,
    Math.floor((scrollTop - LIST_PADDING) / ROW_HEIGHT) - OVERSCAN_ROWS
  );
  const windowEnd = Math.min(
    filteredParts.length,
    Math.ceil((scrollTop + viewportHeight - LIST_PADDING) / ROW_HEIGHT) + OVERSCAN_ROWS
  );
  const windowedParts = filteredParts.slice(windowStart, windowEnd);
  const totalListHeight = filteredParts.length * ROW_HEIGHT + LIST_PADDING * 2;
  const centerIndex = (windowStart + windowEnd) / 2;

  return (
    <div className="flex flex-col h-full text-xs">
      {/* Busca e Seletor de Categorias Estilizado CAD */}
      <div className="p-3 border-b border-[#303038] space-y-2.5 bg-[#1e1e24]">
        {/* Indicador de Catálogo Oficial */}
        <div className="flex items-center justify-between text-[10px] text-zinc-400">
          <span className="flex items-center gap-1 text-amber-400 font-medium">
            <Database size={11} />
            <span>Biblioteca LDraw Oficial</span>
          </span>
          <span className="font-mono text-zinc-400">
            {isLoading ? 'Carregando parts.lst...' : `${allParts.length.toLocaleString('pt-BR')} peças`}
          </span>
        </div>

        {/* Campo de Busca */}
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-2.5 text-zinc-500 pointer-events-none" />
          <input
            type="text"
            placeholder="Buscar peça ou código (ex: 3001, technic, slope)..."
            value={searchQuery}
            onChange={(e) => handleSearchChange(e.target.value)}
            className="w-full bg-[#16161b] border border-[#34343f] rounded-md pl-8 pr-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500/40 transition-colors"
          />
        </div>

        {/* Seletor Oficial de Taxonomia LDraw */}
        <div className="space-y-1">
          <div className="text-[10px] uppercase font-bold text-zinc-400 tracking-wider flex items-center justify-between">
            <span>Categoria Oficial LDraw</span>
            <span className="font-mono text-amber-400 text-[10px]">
              {filteredParts.length.toLocaleString('pt-BR')} {filteredParts.length === 1 ? 'peça' : 'peças'}
            </span>
          </div>
          <div className="relative">
            <select
              value={selectedCategory}
              onChange={(e) => handleCategoryChange(e.target.value)}
              className="w-full appearance-none bg-[#16161b] hover:bg-[#1a1a20] border border-[#34343f] hover:border-amber-500/40 rounded-md px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500/40 cursor-pointer transition-colors pr-8 font-medium shadow-sm"
            >
              {CATEGORIES_LIST.map((cat) => (
                <option key={cat.key} value={cat.key} className="bg-[#1e1e24] text-zinc-200 py-1">
                  {cat.icon} {cat.label}
                </option>
              ))}
            </select>
            <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2.5 text-zinc-400">
              <ChevronDown size={14} />
            </div>
          </div>
        </div>
      </div>

      {/* Lista de Peças Virtualizada (janela deslizante + limpeza imediata de fora da tela) */}
      <div ref={listRef} onScroll={handleScroll} className="flex-1 overflow-y-auto">
        {filteredParts.length === 0 && !isLoading ? (
          <div className="text-center py-8 text-zinc-500">
            Nenhuma peça encontrada com "{searchQuery}".
          </div>
        ) : (
          <div className="relative mx-3" style={{ height: totalListHeight }}>
            {windowedParts.map((part, offset) => {
              const index = windowStart + offset;
              const isCurrentlyPlacing = placingPartId === part.id;
              const priority = 100 - Math.min(99, Math.abs(index - centerIndex));

              return (
                <div
                  key={`${catalogEpoch}:${part.id}`}
                  className="absolute left-0 right-0"
                  style={{
                    top: LIST_PADDING + index * ROW_HEIGHT,
                    height: CARD_HEIGHT,
                  }}
                >
                  <div
                    onClick={() => onAddPart(part)}
                    className={`border rounded-lg p-2.5 transition-all group flex flex-col gap-2 shadow-sm cursor-pointer h-full overflow-hidden ${
                      isCurrentlyPlacing
                        ? 'bg-amber-500/15 border-amber-500 ring-1 ring-amber-500/50'
                        : 'bg-[#24242c] hover:bg-[#2c2c36] border-[#353540] hover:border-amber-500/50'
                    }`}
                    title="Clique para grudar no cursor e posicionar na viewport"
                  >
                    <div className="flex items-start justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="relative w-11 h-11 shrink-0">
                          <PartThumbnail
                            partId={part.id}
                            partName={part.name}
                            activeColorCode={activeColorCode}
                            className="w-full h-full"
                            isActive={isActive}
                            priority={priority}
                            requestEpoch={catalogEpoch}
                          />
                          <span
                            className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full border border-white/50 shadow"
                            style={{ backgroundColor: activeColorHex }}
                            title="Cor ativa para posicionamento"
                          />
                        </div>
                        <div>
                          <h4 className="font-semibold text-zinc-200 text-xs flex items-center gap-1.5 line-clamp-1">
                            {part.name}
                            <span className="font-mono text-[10px] text-zinc-400 bg-[#191920] px-1 rounded border border-[#30303a] shrink-0">
                              #{part.id}
                            </span>
                          </h4>
                          <span className="text-[10px] text-zinc-400 flex items-center gap-1">
                            <span>{part.dimensions.studsX}x{part.dimensions.studsZ} studs</span>
                            <span>•</span>
                            <span className="text-amber-400/90 font-medium">{part.category}</span>
                            {part.isFlexible && (
                              <>
                                <span>•</span>
                                <span className="text-cyan-400 text-[9px] uppercase font-bold">Flexível</span>
                              </>
                            )}
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onAddPart(part);
                        }}
                        className={`p-1.5 rounded transition-all shadow-sm flex items-center gap-1 ${
                          isCurrentlyPlacing
                            ? 'bg-amber-500 text-zinc-950 font-semibold'
                            : 'bg-amber-600 hover:bg-amber-500 text-white'
                        }`}
                        title="Posicionar na viewport (estilo Bricklink Studio)"
                      >
                        {isCurrentlyPlacing ? <MousePointerClick size={14} /> : <Plus size={14} />}
                      </button>
                    </div>

                    {/* Informações LDraw */}
                    <div className="bg-[#1a1a20] px-2 py-1 rounded text-[10px] text-zinc-400 font-mono flex items-center justify-between border border-[#2b2b35]">
                      <span>LDU: {part.lduSize.x}×{part.lduSize.y}×{part.lduSize.z}</span>
                      <span className={part.hasStuds ? 'text-amber-400/90 font-sans' : 'text-zinc-500 font-sans'}>
                        {part.hasStuds ? 'Com pinos' : part.isFlexible ? 'Flexível (Spline)' : 'Sem pinos'}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
