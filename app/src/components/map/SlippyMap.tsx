import Box from '@mui/material/Box';
import type { Feature } from 'geojson';
import { useDeepCompareEffect } from 'hooks/useDeepCompareEffect';
import { isEqual, omit } from 'lodash-es';
import {
  type ErrorEvent as MapLibreErrorEvent,
  Map as MapLibreMap,
  type MapGeoJSONFeature,
  type MapLibreEvent,
  type MapMouseEvent,
  type MapSourceDataEvent
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import {
  TerraDraw,
  TerraDrawLineStringMode,
  TerraDrawPointMode,
  TerraDrawPolygonMode,
  TerraDrawSelectMode
} from 'terra-draw';
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter';
import { SlippyMapDrawToolbar } from './components/SlippyMapDrawToolbar';
import { configureMapLibreWorker } from './maplibre-worker';
import type { ISlippyMapLayer, ISlippyMapProps, MapClickPosition, SlippyMapDrawMode } from './SlippyMap.interface';
import {
  areFeatureSetsEqual,
  coveringTilesForSource,
  extractSnapshotFeatures,
  hasEnabledDrawControl,
  isDrawModeEnabled,
  isSupportedDrawFeature,
  normalizeFeaturesForDraw,
  SLIPPY_MAP_DEFAULT_STYLE
} from './SlippyMap.utils';

/**
 * The paint a layer declares, as a plain record; every layer type's `paint` is optional.
 *
 * @param {ISlippyMapLayer} layer
 * @return {*}  {Record<string, unknown>}
 */
const paintOf = (layer: ISlippyMapLayer): Record<string, unknown> =>
  ('paint' in layer.specification && layer.specification.paint) || {};

/**
 * Select mode flags enabling feature editing per draw mode: features can be dragged, and line/polygon vertices can
 * be dragged, inserted (via midpoints), and deleted.
 */
const SELECT_MODE_FLAGS = {
  point: { feature: { draggable: true } },
  linestring: { feature: { draggable: true, coordinates: { draggable: true, midpoints: true, deletable: true } } },
  polygon: { feature: { draggable: true, coordinates: { draggable: true, midpoints: true, deletable: true } } }
};

/**
 * Prefix of the map layer ids the drawing library registers. Passed to the adapter explicitly (rather than relying
 * on its default) because consumer layers are inserted BELOW the first layer carrying this prefix: drawn geometry
 * must always render above tile/basemap content, whichever order the two are (re)applied in.
 */
const TERRA_DRAW_LAYER_PREFIX = 'td';

/**
 * A reusable interactive map component (MapLibre) that displays GeoJSON features and exposes drawing events through
 * callbacks.
 *
 * The component holds no business state: consumers own the features (pass them via `features`, persist the features
 * emitted by the `onDraw*` callbacks) and all display options. Map and drawing library internals stay inside the
 * component.
 *
 * @example
 * <SlippyMap
 *   sx={{ height: 500 }}
 *   initialCenter={[-125, 52.5]}
 *   initialZoom={5}
 *   features={features}
 *   drawControls={{ polygon: true, trash: true }}
 *   onDrawCreate={(createdFeatures) => setFeatures((current) => [...current, ...createdFeatures])}
 *   onDrawUpdate={(updatedFeatures) => setFeatures(updatedFeatures)}
 *   onDrawDelete={(remainingFeatures) => setFeatures(remainingFeatures)}
 * />
 *
 * An optional ref exposes a deliberately narrow imperative camera handle (`SlippyMapHandle`); the map instance
 * itself is never handed out.
 *
 * @param {ISlippyMapProps} props
 * @return {JSX.Element}
 */
export const SlippyMap = (props: ISlippyMapProps) => {
  const {
    ref,
    id,
    features,
    drawControls,
    readOnly,
    onDrawCreate,
    onDrawUpdate,
    onDrawDelete,
    tileSources,
    layers,
    transformRequest,
    onEmptyMapClick,
    onMapLoad,
    onSourceError,
    onSourceTileLoad,
    onViewportChange,
    onUserZoom,
    sx
  } = props;

  const isEditable = hasEnabledDrawControl(drawControls) && !readOnly;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const drawRef = useRef<TerraDraw | null>(null);
  // Suppresses drawing event handlers while the component itself is mutating the drawing library's store
  const isSyncingRef = useRef(false);
  // Ids of the real (consumer-facing) features currently on the map. Used to tell deletions of real features apart
  // from deletions of the drawing library's internal helper features, which arrive as identical store events.
  const realFeatureIdsRef = useRef<Set<string | number>>(new Set());
  const selectedFeatureIdRef = useRef<string | number | null>(null);
  // Latest props, so drawing event handlers (bound once on map load) never read stale values
  const callbacksRef = useRef({
    onDrawCreate,
    onDrawUpdate,
    onDrawDelete,
    onEmptyMapClick,
    onMapLoad,
    onSourceError,
    onSourceTileLoad,
    onViewportChange,
    onUserZoom
  });
  const featuresRef = useRef<Feature[]>(features ?? []);
  const isEditableRef = useRef(isEditable);
  // Source/layer ids this component applied, so replacing them never touches the drawing library's own
  const appliedSourceIdsRef = useRef<string[]>([]);
  const appliedLayerIdsRef = useRef<string[]>([]);
  // Paint each applied layer currently carries, so a paint change can be applied in place rather than by re-applying
  // every source and layer.
  const appliedPaintRef = useRef<Record<string, Record<string, unknown>>>({});
  const hasMapLoadedRef = useRef(false);
  const hasFallenBackToDefaultStyleRef = useRef(false);
  const mapContentRef = useRef({ tileSources, layers });
  // Layers that take part in hit testing: those declaring a click handler or a popup.
  const interactiveLayersRef = useRef<ISlippyMapLayer[]>([]);
  // Read per request rather than captured at mount, so a rotated credential applies without rebuilding the map
  const transformRequestRef = useRef(transformRequest);
  const [isMapLoaded, setIsMapLoaded] = useState(false);
  // Display options are applied on mount only
  const initialViewRef = useRef({
    initialCenter: props.initialCenter,
    initialZoom: props.initialZoom,
    mapStyle: props.mapStyle,
    mapOptions: props.mapOptions
  });

  const [activeDrawMode, setActiveDrawMode] = useState<SlippyMapDrawMode | null>(null);
  const [selectedFeatureId, setSelectedFeatureId] = useState<string | number | null>(null);
  // The open popup, if any. The layer is held by id rather than by reference so the content is always rendered by the
  // consumer's current `popupRender`, and a popup whose layer goes away disappears with it.
  const [popup, setPopup] = useState<{
    layerId: string;
    feature: MapGeoJSONFeature;
    lngLat: MapClickPosition['lngLat'];
  } | null>(null);
  const popupAnchorRef = useRef<HTMLDivElement | null>(null);

  const easeTo = useCallback((options: { center: [number, number]; zoom?: number }) => {
    mapRef.current?.easeTo(options);
  }, []);

  const getZoom = useCallback(() => mapRef.current?.getZoom(), []);

  const fitBounds = useCallback(
    (
      bounds: [[number, number], [number, number]],
      options: { maxZoom: number; padding: number; duration?: number }
    ) => {
      mapRef.current?.fitBounds(bounds, options);
    },
    []
  );

  const closePopup = useCallback(() => {
    setPopup(null);
  }, []);

  useImperativeHandle(ref, () => ({ easeTo, fitBounds, getZoom }), [easeTo, fitBounds, getZoom]);

  useEffect(() => {
    callbacksRef.current = {
      onDrawCreate,
      onDrawUpdate,
      onDrawDelete,
      onEmptyMapClick,
      onMapLoad,
      onSourceError,
      onSourceTileLoad,
      onViewportChange,
      onUserZoom
    };
    featuresRef.current = features ?? [];
    isEditableRef.current = isEditable;
    mapContentRef.current = { tileSources, layers };
    interactiveLayersRef.current = (layers ?? []).filter((layer) => layer.onClick || layer.popupRender);
    transformRequestRef.current = transformRequest;
  });

  /**
   * Replaces the sources and layers this component applied with the current props.
   *
   * Layers are removed before their sources (MapLibre rejects removing a source still in use), then re-added in the
   * order given so the consumer controls draw order among its own layers. Every consumer layer is inserted BELOW the
   * drawing library's layers: an opaque basemap added above them would hide drawn geometry entirely, and this holds
   * on every re-apply, not just the first. Only ids this component added are removed, so the drawing library's own
   * sources and layers are left untouched.
   */
  const applyMapContent = useCallback((map: MapLibreMap) => {
    const { tileSources: currentSources, layers: currentLayers } = mapContentRef.current;

    // The features an open popup describes are about to be re-requested, so whatever it is anchored to may not come
    // back.
    setPopup(null);

    for (const layerId of appliedLayerIdsRef.current) {
      if (map.getLayer(layerId)) {
        map.removeLayer(layerId);
      }
    }

    for (const sourceId of appliedSourceIdsRef.current) {
      if (map.getSource(sourceId)) {
        map.removeSource(sourceId);
      }
    }

    appliedLayerIdsRef.current = [];
    appliedSourceIdsRef.current = [];
    appliedPaintRef.current = {};

    for (const [sourceId, source] of Object.entries(currentSources ?? {})) {
      map.addSource(sourceId, source);
      appliedSourceIdsRef.current.push(sourceId);
    }

    // The lowest drawing-library layer; consumer layers are inserted before (below) it.
    const firstDrawLayerId = map
      .getStyle()
      .layers?.find((layer) => layer.id.startsWith(`${TERRA_DRAW_LAYER_PREFIX}-`))?.id;

    for (const layer of currentLayers ?? []) {
      map.addLayer(layer.specification, firstDrawLayerId);
      appliedLayerIdsRef.current.push(layer.specification.id);
      appliedPaintRef.current[layer.specification.id] = { ...paintOf(layer) };
    }
  }, []);

  /**
   * Replaces the features displayed on the map with the provided features, skipping the update when the provided
   * features already match what is displayed (ie: the consumer passed back the features that the map emitted).
   */
  const syncFeaturesIntoDraw = useCallback((incomingFeatures: Feature[]) => {
    const draw = drawRef.current;

    if (!draw) {
      // The map has not loaded yet; the load handler performs the initial sync
      return;
    }

    const currentFeatures = extractSnapshotFeatures(draw.getSnapshot());

    if (areFeatureSetsEqual(incomingFeatures.filter(isSupportedDrawFeature), currentFeatures)) {
      return;
    }

    const { normalized, skipped } = normalizeFeaturesForDraw(incomingFeatures);

    if (skipped.length) {
      console.warn(
        'SlippyMap: skipped features with unsupported geometry types',
        skipped.map((feature) => feature.geometry.type)
      );
    }

    isSyncingRef.current = true;
    try {
      if (selectedFeatureIdRef.current !== null) {
        draw.deselectFeature(selectedFeatureIdRef.current);
      }

      draw.clear();

      if (normalized.length) {
        const invalidResults = draw.addFeatures(normalized).filter((result) => !result.valid);

        if (invalidResults.length) {
          console.warn('SlippyMap: some features failed drawing library validation', invalidResults);
        }
      }
    } finally {
      isSyncingRef.current = false;
    }

    selectedFeatureIdRef.current = null;
    setSelectedFeatureId(null);
  }, []);

  useEffect(() => {
    const container = containerRef.current;

    if (!container) {
      return;
    }

    const { initialCenter, initialZoom, mapStyle, mapOptions } = initialViewRef.current;

    configureMapLibreWorker();

    const map = new MapLibreMap({
      ...mapOptions,
      container,
      style: mapStyle ?? SLIPPY_MAP_DEFAULT_STYLE,
      center: initialCenter ?? [0, 0],
      zoom: initialZoom ?? 0,
      // Stable wrapper around the latest `transformRequest`. MapLibre captures this once, but it reads the ref on
      // every request, so a consumer can rotate a short-lived credential without the map being rebuilt.
      transformRequest: (url, resourceType) => transformRequestRef.current?.(url, resourceType) ?? { url },
      // Resizing is handled by the ResizeObserver below; keep this last so `mapOptions` cannot re-enable it
      trackResize: false
    });
    mapRef.current = map;

    /**
     * Emits the create/update callbacks when a drawing or editing action completes.
     */
    const handleDrawFinish = (featureId: string | number, context: { mode: string; action: string }) => {
      const draw = drawRef.current;

      if (!draw || isSyncingRef.current) {
        return;
      }

      const currentFeatures = extractSnapshotFeatures(draw.getSnapshot());
      realFeatureIdsRef.current = new Set(currentFeatures.map((feature) => feature.id as string | number));

      if (context.action === 'draw') {
        const createdFeature = currentFeatures.find((feature) => feature.id === featureId);

        if (createdFeature) {
          callbacksRef.current.onDrawCreate?.([createdFeature]);
        }

        return;
      }

      callbacksRef.current.onDrawUpdate?.(currentFeatures);
    };

    /**
     * Emits the delete callback for user-driven deletions of real features (eg: keyboard `Delete`), which fire no
     * `finish` event. The drawing library also creates/deletes internal helper features (selection points, closing
     * points, etc) through identical store events, so deletions only count when a tracked real feature id was
     * removed. Programmatic store changes made by this component are ignored.
     */
    const handleDrawChange = (
      featureIds: (string | number)[],
      type: string,
      context?: { origin?: string; target?: string }
    ) => {
      if (type !== 'create' && type !== 'delete') {
        return;
      }

      const draw = drawRef.current;

      if (!draw) {
        return;
      }

      const wasRealFeatureDeleted =
        type === 'delete' && featureIds.some((featureId) => realFeatureIdsRef.current.has(featureId));

      const currentFeatures = extractSnapshotFeatures(draw.getSnapshot());
      realFeatureIdsRef.current = new Set(currentFeatures.map((feature) => feature.id as string | number));

      if (!wasRealFeatureDeleted || isSyncingRef.current || context?.origin === 'api') {
        return;
      }

      selectedFeatureIdRef.current = null;
      setSelectedFeatureId(null);

      callbacksRef.current.onDrawDelete?.(currentFeatures);
    };

    /**
     * Tracks the currently selected feature (enables the trash control).
     */
    const handleFeatureSelect = (featureId: string | number) => {
      selectedFeatureIdRef.current = featureId;
      setSelectedFeatureId(featureId);
    };

    /**
     * Clears the selected feature.
     */
    const handleFeatureDeselect = () => {
      selectedFeatureIdRef.current = null;
      setSelectedFeatureId(null);
    };

    /**
     * Initializes the drawing library once the map style has loaded (the drawing library adds sources/layers to the
     * map and requires a loaded style).
     */
    /**
     * Routes a click to the handler of the layer that rendered the topmost feature under the cursor, or reports an
     * empty click when nothing interactive is there.
     */
    const handleMapClick = (event: MapMouseEvent) => {
      const position = {
        point: { x: event.point.x, y: event.point.y },
        lngLat: { lng: event.lngLat.lng, lat: event.lngLat.lat }
      };

      const interactiveLayers = interactiveLayersRef.current.filter((layer) => map.getLayer(layer.specification.id));

      // Topmost first, so where interactive layers overlap the one drawn on top wins.
      const [topmost] = interactiveLayers.length
        ? map.queryRenderedFeatures(event.point, {
            layers: interactiveLayers.map((layer) => layer.specification.id)
          })
        : [];

      if (!topmost) {
        setPopup(null);
        callbacksRef.current.onEmptyMapClick?.(position);
        return;
      }

      const clickedLayer = interactiveLayers.find((layer) => layer.specification.id === topmost.layer.id);

      clickedLayer?.onClick?.(topmost, position);
      // A click on a layer without a popup still dismisses the open one, so a stale popup can never outlive the
      // selection it describes.
      setPopup(
        clickedLayer?.popupRender
          ? { layerId: clickedLayer.specification.id, feature: topmost, lngLat: position.lngLat }
          : null
      );
    };

    /**
     * Shows a pointer cursor over interactive layers, so clickable features look clickable.
     */
    const handleMapMouseMove = (event: MapMouseEvent) => {
      // The drawing library manages the cursor itself in its select and draw modes (crosshair while
      // drawing, move over a draggable feature); writing to the canvas cursor here every mousemove
      // would clobber it. Hover styling only applies in the read-only `static` mode.
      if (drawRef.current?.getMode() !== 'static') {
        return;
      }

      const layerIds = interactiveLayersRef.current
        .map((layer) => layer.specification.id)
        .filter((layerId) => map.getLayer(layerId));

      if (!layerIds.length) {
        return;
      }

      const isOverFeature = map.queryRenderedFeatures(event.point, { layers: layerIds }).length > 0;
      map.getCanvas().style.cursor = isOverFeature ? 'pointer' : '';
    };

    /**
     * Replace a style that never loaded with the blank default.
     *
     * MapLibre fires `load` only once a complete style is in place, and the consumer's sources and layers are applied
     * there, so a style document that fails to arrive would otherwise leave the map with no data on it at all. The
     * blank style makes no network requests and cannot fail in turn, and the swap re-runs the load path, so the cost
     * of an unreachable provider stays what it should be: the backdrop, not the map.
     *
     * Only ever done once, and only before the map has loaded — past that point the style is in place and a failure
     * belongs to a source rather than the style document.
     */
    const fallBackToDefaultStyle = () => {
      if (hasFallenBackToDefaultStyleRef.current || hasMapLoadedRef.current) {
        return;
      }

      hasFallenBackToDefaultStyleRef.current = true;
      map.setStyle(SLIPPY_MAP_DEFAULT_STYLE);
    };

    /**
     * Surfaces source load failures, which is how a consumer learns that a tile request was rejected:
     * `transformRequest` only sees outgoing requests, never responses.
     *
     * A failure carrying no source is the style document's own: MapLibre reports those against the map rather than
     * against any source it never got as far as reading.
     */
    const handleMapError = (event: MapLibreErrorEvent & { sourceId?: string }) => {
      const sourceId = event.sourceId;

      if (!sourceId) {
        fallBackToDefaultStyle();
        return;
      }

      if (!appliedSourceIdsRef.current.includes(sourceId)) {
        return;
      }

      callbacksRef.current.onSourceError?.(sourceId, event.error);
    };

    /**
     * Surfaces tile loads of the applied sources. MapLibre reports a failed tile as an error instead, so a source data
     * event that carries a tile is a tile that loaded.
     */
    const handleSourceData = (event: MapSourceDataEvent) => {
      if (!event.tile || !appliedSourceIdsRef.current.includes(event.sourceId)) {
        return;
      }

      callbacksRef.current.onSourceTileLoad?.(event.sourceId);
    };

    /**
     * Reports the viewport to the consumer, with the means to ask which tiles any applied source needs for it.
     */
    const emitViewport = () => {
      const [[west, south], [east, north]] = map.getBounds().toArray();

      callbacksRef.current.onViewportChange?.({
        bounds: [west, south, east, north],
        zoom: map.getZoom(),
        coveringTiles: (sourceId) => coveringTilesForSource(map, mapContentRef.current.tileSources?.[sourceId])
      });
    };

    const handleZoomStart = (event: MapLibreEvent) => {
      if (event.originalEvent) {
        callbacksRef.current.onUserZoom?.();
      }
    };

    const handleMapLoad = () => {
      const adapter = new TerraDrawMapLibreGLAdapter({ map, prefixId: TERRA_DRAW_LAYER_PREFIX });

      const draw = new TerraDraw({
        adapter,
        modes: [
          new TerraDrawPointMode(),
          new TerraDrawLineStringMode(),
          new TerraDrawPolygonMode(),
          new TerraDrawSelectMode({ flags: SELECT_MODE_FLAGS })
        ]
      });
      drawRef.current = draw;

      draw.start();
      draw.on('finish', handleDrawFinish);
      draw.on('change', handleDrawChange);
      draw.on('select', handleFeatureSelect);
      draw.on('deselect', handleFeatureDeselect);
      // The built-in `static` mode ignores all map interactions
      draw.setMode(isEditableRef.current ? 'select' : 'static');

      syncFeaturesIntoDraw(featuresRef.current);

      // Applied after the drawing library starts, so its layers exist and consumer layers can be
      // inserted below them (drawn geometry always renders on top).
      applyMapContent(map);

      hasMapLoadedRef.current = true;
      setIsMapLoaded(true);
      emitViewport();
      callbacksRef.current.onMapLoad?.();
    };
    map.once('load', handleMapLoad);
    map.on('click', handleMapClick);
    map.on('mousemove', handleMapMouseMove);
    map.on('error', handleMapError);
    map.on('sourcedata', handleSourceData);
    map.on('zoomstart', handleZoomStart);
    // Fires after a resize as well, so a map shown after being hidden reports the viewport it now has.
    map.on('moveend', emitViewport);

    let resizeObserver: ResizeObserver | undefined;

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        // A hidden container measures 0x0 and reports it here — a consumer that keeps the map mounted behind
        // another view (as the search results panel does) hits this on every switch. Resizing the map to nothing
        // would only be undone by the resize back, so it is skipped: the map keeps the dimensions it had, and the
        // observer fires again with the real ones when the container is shown.
        const { width, height } = container.getBoundingClientRect();

        if (!width || !height) {
          return;
        }

        mapRef.current?.resize();
      });
      resizeObserver.observe(container);
    }

    return () => {
      resizeObserver?.disconnect();

      map.off('click', handleMapClick);
      map.off('mousemove', handleMapMouseMove);
      map.off('error', handleMapError);
      map.off('sourcedata', handleSourceData);
      map.off('zoomstart', handleZoomStart);
      map.off('moveend', emitViewport);

      appliedLayerIdsRef.current = [];
      appliedSourceIdsRef.current = [];
      appliedPaintRef.current = {};
      hasMapLoadedRef.current = false;
      hasFallenBackToDefaultStyleRef.current = false;
      setIsMapLoaded(false);

      const draw = drawRef.current;

      if (draw) {
        draw.off('finish', handleDrawFinish);
        draw.off('change', handleDrawChange);
        draw.off('select', handleFeatureSelect);
        draw.off('deselect', handleFeatureDeselect);
        // Removes the drawing library's layers/sources/listeners from the map, and must run before `map.remove()`
        draw.stop();
        drawRef.current = null;
      }

      map.remove();
      mapRef.current = null;
    };
    // Both dependencies are stable (`useCallback` with no dependencies), so the map is created once
  }, [syncFeaturesIntoDraw, applyMapContent]);

  useDeepCompareEffect(() => {
    syncFeaturesIntoDraw(features ?? []);
  }, [features ?? []]);

  useDeepCompareEffect(() => {
    const map = mapRef.current;

    if (!map || !isMapLoaded) {
      // The map has not loaded yet; the load handler performs the initial apply
      return;
    }

    applyMapContent(map);
    // Compared against the layer specifications rather than the layers themselves: the click handlers are read from a
    // ref at event time, and a deep compare tests functions by reference, so an inline handler would re-apply (and
    // re-request every tile) on every render. Paint and filters are left out too: they are applied in place below.
  }, [
    tileSources ?? {},
    (layers ?? []).map((layer) => omit(layer.specification, ['paint', 'filter'])),
    isMapLoaded,
    applyMapContent
  ]);

  // Feature selection changes only layer filters. Keep sources and their loaded tiles intact.
  useDeepCompareEffect(() => {
    const map = mapRef.current;
    if (!map || !isMapLoaded) {
      return;
    }
    for (const layer of layers ?? []) {
      if ('source' in layer.specification && map.getLayer(layer.specification.id)) {
        const filter = 'filter' in layer.specification ? layer.specification.filter : undefined;
        if (!isEqual(map.getFilter(layer.specification.id), filter)) {
          setPopup(null);
          map.setFilter(layer.specification.id, filter ?? null);
        }
      }
    }
  }, [
    (layers ?? []).map((layer) => [
      layer.specification.id,
      'filter' in layer.specification ? layer.specification.filter : undefined
    ]),
    isMapLoaded
  ]);

  // Paint is the one class of layer property MapLibre updates without laying anything out again or requesting a
  // tile, so it is the path a consumer can drive state through (an opacity, a colour) without the sources being torn
  // down around it. A property the layer stops declaring is reset to its default.
  useDeepCompareEffect(() => {
    const map = mapRef.current;

    if (!map || !isMapLoaded) {
      return;
    }

    for (const layer of layers ?? []) {
      const layerId = layer.specification.id;

      if (!map.getLayer(layerId)) {
        continue;
      }

      const nextPaint = paintOf(layer);
      const previousPaint = appliedPaintRef.current[layerId] ?? {};

      for (const name of new Set([...Object.keys(previousPaint), ...Object.keys(nextPaint)])) {
        if (!isEqual(previousPaint[name], nextPaint[name])) {
          // Every name is read from a layer specification's `paint`, so it is a paint property MapLibre knows.
          map.setPaintProperty(
            layerId,
            name as Parameters<MapLibreMap['setPaintProperty']>[1],
            nextPaint[name] as Parameters<MapLibreMap['setPaintProperty']>[2]
          );
        }
      }

      appliedPaintRef.current[layerId] = { ...nextPaint };
    }
  }, [(layers ?? []).map((layer) => [layer.specification.id, paintOf(layer)]), isMapLoaded]);

  // The drawing library's mode is state of its own, so it has to be re-reconciled with the props on every change to
  // them, not only when editability flips. A mode whose control has since been withdrawn keeps interpreting map
  // clicks even though the toolbar no longer offers a way out of it.
  //
  // Deep compared: `drawControls` is an object a consumer typically writes inline, so a reference comparison would
  // reconcile on every render and drop the user out of the mode they are drawing in.
  useDeepCompareEffect(() => {
    const draw = drawRef.current;

    if (!draw) {
      // The map has not loaded yet; the load handler applies the initial mode
      return;
    }

    if (!isEditable) {
      if (selectedFeatureIdRef.current !== null) {
        draw.deselectFeature(selectedFeatureIdRef.current);
      }

      // The built-in `static` mode ignores all map interactions
      draw.setMode('static');
      setActiveDrawMode(null);
      setSelectedFeatureId(null);
      selectedFeatureIdRef.current = null;

      return;
    }

    const currentMode = draw.getMode();

    // Already in the neutral mode, or in a draw mode the consumer still offers: leave the user where they are.
    if (currentMode === 'select' || isDrawModeEnabled(currentMode, drawControls)) {
      return;
    }

    // Either `static`, because the map has just become editable, or a draw mode whose control has been withdrawn.
    draw.setMode('select');
    setActiveDrawMode(null);
    setSelectedFeatureId(null);
    selectedFeatureIdRef.current = null;
  }, [isEditable, drawControls ?? {}]);

  // Keep an open popup over its geography. Anchoring to a projected position rather than to the pixel that was
  // clicked is what lets the popup survive a pan or a zoom instead of having to be dismissed by one. The position is
  // written straight to the element: `move` fires every frame of a pan, and re-rendering the popup's content that
  // often would be wasteful.
  //
  // Laid out before the browser paints, because the popup renders at the container's origin until this runs — as a
  // passive effect it would show there for a frame on every open, then jump to the feature.
  useLayoutEffect(() => {
    const map = mapRef.current;

    if (!map || !popup) {
      return;
    }

    const positionPopup = () => {
      const { x, y } = map.project([popup.lngLat.lng, popup.lngLat.lat]);

      if (popupAnchorRef.current) {
        popupAnchorRef.current.style.transform = `translate(${x}px, ${y}px)`;
      }
    };

    positionPopup();
    map.on('move', positionPopup);
    map.on('resize', positionPopup);

    return () => {
      map.off('move', positionPopup);
      map.off('resize', positionPopup);
    };
  }, [popup]);

  // Escape dismisses the popup, matching how transient surfaces behave elsewhere. Bound only while one is open, so
  // the map never swallows Escape from the page around it.
  useEffect(() => {
    if (!popup) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPopup(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [popup]);

  /**
   * Activates the provided draw mode, or returns to the select mode when `null`.
   */
  const handleSelectMode = (mode: SlippyMapDrawMode | null) => {
    const draw = drawRef.current;

    if (!draw) {
      return;
    }

    draw.setMode(mode ?? 'select');
    setActiveDrawMode(mode);
  };

  /**
   * Deletes the currently selected feature and emits the delete callback with the remaining features.
   */
  const handleTrash = () => {
    const draw = drawRef.current;
    const selectedId = selectedFeatureIdRef.current;

    if (!draw || selectedId === null) {
      return;
    }

    isSyncingRef.current = true;
    try {
      draw.deselectFeature(selectedId);
      draw.removeFeatures([selectedId]);
    } finally {
      isSyncingRef.current = false;
    }

    selectedFeatureIdRef.current = null;
    setSelectedFeatureId(null);

    callbacksRef.current.onDrawDelete?.(extractSnapshotFeatures(draw.getSnapshot()));
  };

  const popupLayer = popup ? layers?.find((layer) => layer.specification.id === popup.layerId) : undefined;
  const popupContent = popupLayer?.popupRender?.({
    feature: popup!.feature,
    lngLat: popup!.lngLat,
    close: closePopup,
    easeTo,
    fitBounds,
    getZoom
  });

  return (
    <Box
      id={id}
      data-testid="slippy-map"
      sx={[{ position: 'relative', overflow: 'hidden' }, ...(Array.isArray(sx) ? sx : [sx ?? false])]}>
      <Box ref={containerRef} data-testid="slippy-map-container" sx={{ position: 'absolute', inset: 0 }} />
      {popupContent && (
        // Rendered inside the map's own container: the coordinates it is positioned by are the map canvas's, so
        // anchoring it anywhere else would only work while the two happened to line up.
        <Box
          ref={popupAnchorRef}
          data-testid="slippy-map-popup"
          sx={{ position: 'absolute', top: 0, left: 0, zIndex: (theme) => theme.zIndex.tooltip }}>
          {/* Sits just above-right of the anchored point, so the geometry it describes stays visible. */}
          <Box sx={{ transform: 'translate(12px, -50%)' }}>{popupContent}</Box>
        </Box>
      )}
      {isEditable && (
        <SlippyMapDrawToolbar
          drawControls={drawControls ?? {}}
          activeDrawMode={activeDrawMode}
          isTrashEnabled={selectedFeatureId !== null}
          onSelectMode={handleSelectMode}
          onTrash={handleTrash}
        />
      )}
    </Box>
  );
};
