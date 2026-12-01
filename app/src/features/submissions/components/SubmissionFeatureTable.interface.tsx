import { GridPaginationModel, GridRowParams, GridSortModel, MuiEvent } from '@mui/x-data-grid';
import { ReactNode } from 'react';

export type SubmissionFeatureRow = {
  submission_feature_id: number;
  feature_type_name: string;
};

export interface SubmissionFeatureTableProps {
  /** Feature-type tabs that filter the rows, shown above the table. */
  featureTypeTabs: ReactNode;
  rows: SubmissionFeatureRow[];
  rowCount: number;
  isLoading: boolean;
  onRowClick?: (params: GridRowParams<SubmissionFeatureRow>, event: MuiEvent<React.MouseEvent>) => void;
  paginationModel: GridPaginationModel;
  onPaginationModelChange: (model: GridPaginationModel) => void;
  sortModel: GridSortModel;
  onSortModelChange: (model: GridSortModel) => void;
  /** Actions shown beside the Features heading. */
  headerContent?: ReactNode;
}
