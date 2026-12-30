import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { PrimaryButton } from 'components/button/PrimaryButton';
import { DOWNLOAD_BUILD_POLL_INTERVAL_MS, DOWNLOAD_BUILD_POLL_TIMEOUT_MS } from 'constants/download';
import { EXPORT_CONFIG_VERSION, EXPORT_TYPE } from 'constants/export-config-constants';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { DownloadStatus } from 'interfaces/useDownloadApi.interface';
import { CreateExportPayload, DownloadExport, DownloadExportDetail } from 'interfaces/useDownloadExportApi.interface';
import { MouseEvent, useEffect, useRef, useState } from 'react';
import { ApiPaginationRequestOptions } from 'types/pagination';
import { triggerIframeDownload } from 'utils/download';
import { downloadQueryKeys } from 'utils/query-keys/download-query-keys';

interface DownloadVersionExportButtonProps {
  downloadId: string;
  downloadVersionId: string;
  status: DownloadStatus;
  /**
   * The number of features the version holds, or null for a version built before features were counted.
   */
  featureCount: number | null;
}

// Unsorted, the exports of a version are listed newest first, so the first is its latest.
const LATEST_EXPORT_PAGINATION: ApiPaginationRequestOptions = { page: 1, limit: 1 };

/**
 * Renders an action that downloads the standard per-feature-type CSV export of one download version as zip files.
 *
 * The standard export is built when the version is, so a click normally downloads the latest export at once. The
 * button shows its progress, and cannot be clicked, while the version or its latest export is still being built, and
 * is checked again until that finishes or the checks time out. When the version has no export to download, such as
 * when the last build failed, a click builds one and downloads it if it finishes within the wait, while the button
 * stays on screen.
 *
 * A ready version that holds no features has no files, so it has nothing to export: the button cannot be clicked, and
 * its exports are not loaded.
 *
 * @param {DownloadVersionExportButtonProps} props - Selected download and version export state.
 * @return {JSX.Element} The version-aware Export button.
 */
export const DownloadVersionExportButton = ({
  downloadId,
  downloadVersionId,
  status,
  featureCount
}: DownloadVersionExportButtonProps) => {
  const api = useApi();
  const queryClient = useQueryClient();
  const dialogContext = useDialogContext();
  const [isExporting, setIsExporting] = useState(false);
  const isMountedRef = useRef(false);
  const [pollUntil] = useState(() => Date.now() + DOWNLOAD_BUILD_POLL_TIMEOUT_MS);
  const isVersionBuilding = status === 'pending' || status === 'processing';
  const isExportable = status === 'ready' && featureCount !== 0;
  const latestExportQuery = useQuery({
    queryKey: downloadQueryKeys.versionExports(downloadId, downloadVersionId, LATEST_EXPORT_PAGINATION),
    queryFn: isExportable
      ? ({ signal }) =>
          api.downloadExport.listDownloadVersionExports(downloadId, downloadVersionId, LATEST_EXPORT_PAGINATION, {
            signal
          })
      : skipToken,
    refetchInterval: (query) => {
      const latestExportStatus = query.state.data?.exports[0]?.status;
      const isLatestExportBuilding = latestExportStatus === 'pending' || latestExportStatus === 'processing';

      // A build started by a click is waited on by the click itself.
      return isLatestExportBuilding && !isExporting && Date.now() < pollUntil ? DOWNLOAD_BUILD_POLL_INTERVAL_MS : false;
    }
  });
  const latestExport = latestExportQuery.data?.exports[0];
  const isExportBuilding = latestExport?.status === 'pending' || latestExport?.status === 'processing';

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
    };
  }, []);

  /**
   * Fetch an export again, one check at a time, until it has finished building, successfully or not, the wait times
   * out, or the button leaves the screen.
   *
   * @param {DownloadExportDetail} exportDetail - The export as last fetched.
   * @param {number} waitUntil - Time, in milliseconds since the epoch, after which the export is not fetched again.
   * @return {Promise<DownloadExportDetail>} The export as last fetched.
   */
  const pollExport = async (exportDetail: DownloadExportDetail, waitUntil: number): Promise<DownloadExportDetail> => {
    const isBuilding = exportDetail.status === 'pending' || exportDetail.status === 'processing';

    if (!isBuilding || !isMountedRef.current || Date.now() >= waitUntil) {
      return exportDetail;
    }

    await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_BUILD_POLL_INTERVAL_MS));

    if (!isMountedRef.current) {
      return exportDetail;
    }

    const latestExportDetail = await api.downloadExport.getExport(downloadId, exportDetail.download_version_export_id);

    return pollExport(latestExportDetail, waitUntil);
  };

  /**
   * Fetch an export, waiting for it when it is still being built.
   *
   * @param {string} exportId - The export to wait for.
   * @return {Promise<DownloadExportDetail>} The export as last fetched.
   */
  const waitForExport = async (exportId: string): Promise<DownloadExportDetail> => {
    const exportDetail = await api.downloadExport.getExport(downloadId, exportId);

    if (exportDetail.status === 'pending' || exportDetail.status === 'processing') {
      dialogContext.setSnackbar({
        open: true,
        snackbarMessage: 'Preparing the export.'
      });
    }

    return pollExport(exportDetail, Date.now() + DOWNLOAD_BUILD_POLL_TIMEOUT_MS);
  };

  /**
   * Build the standard export of the selected version: one CSV per feature type the version materialized.
   *
   * @return {Promise<DownloadExport>} The export whose build was requested.
   */
  const createStandardExport = async (): Promise<DownloadExport> => {
    const featureTypes = await api.downloadExport.getDownloadVersionFeatureTypes(downloadId, downloadVersionId);
    const payload: CreateExportPayload = {
      version: EXPORT_CONFIG_VERSION,
      export_type: EXPORT_TYPE,
      mode: 'per_feature_type',
      feature_types: featureTypes.map((featureType) => featureType.feature_type),
      merge_steps: []
    };
    const createdExport = await api.downloadExport.createExport(downloadId, downloadVersionId, payload);
    void refreshChangedQueries(queryClient, changedQueryKeys.downloadExport(downloadId, downloadVersionId));

    return createdExport;
  };

  /**
   * Download every part of the selected version's latest export, building an export first when there is none to
   * download.
   *
   * @param {MouseEvent<HTMLButtonElement>} event - The export button click event.
   * @return {Promise<void>}
   */
  const handleExport = async (event: MouseEvent<HTMLButtonElement>): Promise<void> => {
    event.stopPropagation();
    setIsExporting(true);

    try {
      const hasDownloadableExport = latestExport?.status === 'ready' && latestExport.part_count > 0;
      const downloadExport = hasDownloadableExport ? latestExport : await createStandardExport();
      const exportDetail = await waitForExport(downloadExport.download_version_export_id);

      if (!isMountedRef.current) {
        return;
      }

      if (exportDetail.status !== downloadExport.status) {
        void refreshChangedQueries(queryClient, changedQueryKeys.downloadExport(downloadId, downloadVersionId));
      }

      // Still being built when the wait timed out: the button keeps showing its progress.
      if (exportDetail.status === 'pending' || exportDetail.status === 'processing') {
        return;
      }

      if (exportDetail.status !== 'ready' || !exportDetail.parts.length) {
        throw new Error('Export has no downloadable parts');
      }

      for (const part of exportDetail.parts) {
        triggerIframeDownload(part.url);
      }
    } catch {
      if (!isMountedRef.current) {
        return;
      }

      dialogContext.setErrorDialog({
        open: true,
        dialogTitle: 'Export Error',
        dialogText: 'Failed to download the export.',
        onOk: () => dialogContext.setErrorDialog({ open: false }),
        onClose: () => dialogContext.setErrorDialog({ open: false })
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <PrimaryButton
      size="small"
      loading={isExporting || isVersionBuilding || latestExportQuery.isLoading || isExportBuilding}
      disabled={!isExportable}
      onClick={handleExport}>
      Export
    </PrimaryButton>
  );
};
