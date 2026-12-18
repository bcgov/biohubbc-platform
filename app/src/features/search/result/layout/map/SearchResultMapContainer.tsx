import { buildMartinRequestTransform } from 'components/map/martin-request';
import { SlippyMap } from 'components/map/SlippyMap';
import { TileSessionFrame } from 'components/map/TileSessionFrame';
import type { ISlippyMapLayer, ISlippyMapPopupContext } from 'components/map/SlippyMap.interface';
import { useBcBasemap } from 'components/map/useBcBasemap';
import {
  ALL_OF_BC_BBOX,
  MAP_CLUSTER_ZOOM_INCREMENT,
  MAP_FIT_MAX_ZOOM,
  MAP_FIT_PADDING,
  MAP_MAX_ZOOM,
  MAP_MIN_ZOOM,
  MAP_VIEW_MIN_HEIGHT
} from 'constants/spatial';
import { useConfigContext } from 'hooks/useContext';
import { ExpressionTreeExpression } from 'interfaces/expression.interface';
import type { SourceSpecification } from 'maplibre-gl';
import { useCallback, useMemo } from 'react';
import { buildSearchResultLayers, buildSearchResultsSource, SEARCH_RESULTS_SOURCE_ID } from './map-layers';
import { resolveMapSelection } from './map-selection';
import { SearchResultMapPopper } from './SearchResultMapPopper';
import { useMartinSession } from './useMartinSession';

export interface ISearchResultMapContainerProps {
  /** Feature type currently being searched. */
  featureTypeName: string;
  /** Applied search expression, or null for an unfiltered view. */
  expressionTree: ExpressionTreeExpression | null;
  /**
   * Whether the map view is the one on screen.
   *
   * The result panel keeps this component mounted while the table view is showing, so that returning to the map
   * preserves its viewport and loaded tiles. Nothing else tells it that it is hidden: while false it holds what it
   * has and stops talking to the server, and re-mints on the way back.
   */
  isActive: boolean;
  /** Optional submission scope. Memoize derived arrays at the caller to preserve the map session. */
  submissionIds?: number[];
}

/**
 * Map view of the search results.
 *
 * Owns everything search-specific: creating the Martin session, attaching the tile token, replacing the tile source
 * when the search changes, and interpreting cluster selections. `SlippyMap` receives only generic map configuration.
 *
 * @param {ISearchResultMapContainerProps} props - Search state, visibility, and optional submission scope.
 * @returns {JSX.Element} The search results map or its current loading or error state.
 */
export const SearchResultMapContainer = (props: ISearchResultMapContainerProps) => {
  const { featureTypeName, expressionTree, isActive, submissionIds } = props;

  const config = useConfigContext();

  const { status, session, tokenRef, reloadNonce, retry, onTileError, onTileLoad } = useMartinSession(
    featureTypeName,
    expressionTree,
    isActive,
    submissionIds
  );

  const bcBasemap = useBcBasemap(config?.BASEMAP_URL, config?.BASEMAP_ATTRIBUTION);

  const tileSources = useMemo((): Record<string, SourceSpecification> => {
    const sources: Record<string, SourceSpecification> = { ...bcBasemap.tileSources };

    if (session) {
      sources[SEARCH_RESULTS_SOURCE_ID] = buildSearchResultsSource(
        session.martin_url_template,
        session.martin_context_id
      );
    }

    return sources;
  }, [bcBasemap.tileSources, session]);

  /**
   * Describe a clicked cluster. A cluster whose properties do not resolve to a selection gets no popper at all, so a
   * malformed tile cannot break the page.
   *
   * Zooming in centres on the cluster and zooms by the configured increment, never past the maximum: clusters carry
   * no expansion zoom of their own. Dismissing first keeps the popper from riding along with the camera.
   */
  const renderClusterPopup = useCallback((context: ISlippyMapPopupContext) => {
    const selection = resolveMapSelection(context.feature);

    if (!selection) {
      return null;
    }

    const handleZoomIn = () => {
      const currentZoom = context.getZoom() ?? MAP_MIN_ZOOM;

      context.close();
      context.easeTo({
        center: [context.lngLat.lng, context.lngLat.lat],
        zoom: Math.min(currentZoom + MAP_CLUSTER_ZOOM_INCREMENT, MAP_MAX_ZOOM)
      });
    };

    return (
      <SearchResultMapPopper locationCount={selection.locationCount} onZoomIn={handleZoomIn} onClose={context.close} />
    );
  }, []);

  const layers = useMemo((): ISlippyMapLayer[] => {
    const mapLayers: ISlippyMapLayer[] = [...bcBasemap.layers];

    if (session) {
      mapLayers.push(...buildSearchResultLayers(renderClusterPopup));
    }

    return mapLayers;
  }, [bcBasemap.layers, session, renderClusterPopup]);

  // Only Martin tiles carry the token; the basemap style and its assets are requested as MapLibre built them.
  const transformRequest = useMemo(
    () => buildMartinRequestTransform(session?.martin_url_template, tokenRef),
    [session?.martin_url_template, tokenRef]
  );

  const handleSourceError = useCallback(
    (sourceId: string) => {
      // Only the tile source is recoverable here: a rejected tile means the token or context expired, or the
      // context's feature set aged out.
      if (sourceId === SEARCH_RESULTS_SOURCE_ID) {
        onTileError();
      }
    },
    [onTileError]
  );

  const handleSourceTileLoad = useCallback(
    (sourceId: string) => {
      if (sourceId === SEARCH_RESULTS_SOURCE_ID) {
        onTileLoad();
      }
    },
    [onTileLoad]
  );

  return (
    <TileSessionFrame
      testId="search-result-map"
      // The panel slot this view fills is a row flex container, so the frame sizes itself rather than its content.
      minHeight={MAP_VIEW_MIN_HEIGHT}
      status={status}
      session={session}
      onRetry={retry}>
      {(current) => (
        <SlippyMap
          // A new context means a different session, so the map is rebuilt for it. A recovery or manual retry bumps
          // reloadNonce to force a remount that re-requests the tiles; a token-only refresh before expiry changes
          // neither the context id nor the nonce and therefore never remounts.
          key={`${current.martin_context_id}:${reloadNonce}`}
          readOnly
          mapStyle={config?.BASEMAP_FALLBACK_STYLE_URL || undefined}
          mapOptions={{
            minZoom: MAP_MIN_ZOOM,
            maxZoom: MAP_MAX_ZOOM,
            // `bounds` rather than a center and a computed zoom: solving the fit by hand means
            // reimplementing Web Mercator badly. Degrees of latitude and longitude do not cover the
            // same distance on screen — at BC's latitudes a degree of latitude is nearly twice as
            // tall — and the panel's aspect ratio decides which of the two dimensions actually
            // limits the fit. MapLibre already accounts for both. The whole province is the frame:
            // the session carries no extent of its own.
            bounds: [
              [ALL_OF_BC_BBOX[0], ALL_OF_BC_BBOX[1]],
              [ALL_OF_BC_BBOX[2], ALL_OF_BC_BBOX[3]]
            ],
            fitBoundsOptions: { maxZoom: MAP_FIT_MAX_ZOOM, padding: MAP_FIT_PADDING }
          }}
          tileSources={tileSources}
          layers={layers}
          transformRequest={transformRequest}
          onSourceError={handleSourceError}
          onSourceTileLoad={handleSourceTileLoad}
          onViewportChange={bcBasemap.onViewportChange}
          sx={{ flex: '1 1 auto', minHeight: MAP_VIEW_MIN_HEIGHT }}
        />
      )}
    </TileSessionFrame>
  );
};
