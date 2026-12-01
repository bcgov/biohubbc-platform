import Link from '@mui/material/Link';
import { Link as RouterLink } from 'react-router-dom';
import { mdiLock } from '@mdi/js';
import Icon from '@mdi/react';
import { Box, Typography } from '@mui/material';
import { GridCellParams, GridColDef } from '@mui/x-data-grid';
import CustomDataGrid from 'components/data-grid/CustomDataGrid';
import { PropertyValueDisplay } from 'components/property/PropertyValueDisplay';
import { FeatureTableRow, SearchFeatureProperty } from 'interfaces/useSearchApi.interface';
import { useMemo } from 'react';
import { type SubmissionPropertyValuePathResolvers } from 'utils/routes.interface';
import { formatSubmissionPropertyValue } from 'utils/search-result-utils';

interface SearchResultTableLayoutProps<T extends FeatureTableRow> {
  results: T[];
  featureTypeProperties: SearchFeatureProperty[];
  /** Optional destination for property headings when the owning workflow exposes type-level definitions. */
  featureTypePropertiesPath?: string;
  pathResolvers: SubmissionPropertyValuePathResolvers;
  onClick?: (result: T) => void;
}

/**
 * Renders features of one type in a table with a column for each of the type's properties.
 *
 * Table-view layout for result rows. Builds grid columns from the result schema
 * and forwards row clicks to `SearchResultOptions`. Property cells render via
 * `PropertyValueDisplay`, so reference values (taxon) show their label as a link while the
 * column's text value (tooltip) stays the formatted label.
 *
 * @param {SearchResultTableLayoutProps} props - Results, feature type properties, and optional row click callback.
 * @returns {JSX.Element} Search result data grid.
 */
export const SearchResultTableLayout = <T extends FeatureTableRow>({
  results,
  featureTypeProperties,
  featureTypePropertiesPath,
  pathResolvers,
  onClick
}: SearchResultTableLayoutProps<T>) => {
  const columns = useMemo<GridColDef<T>[]>(() => {
    const propertyColumns: GridColDef<T>[] = featureTypeProperties.map((property, index) => ({
      field: String(property.feature_property_id),
      headerName: property.display_name,
      renderHeader: featureTypePropertiesPath
        ? () => (
            <Link component={RouterLink} to={featureTypePropertiesPath} color="inherit" underline="hover">
              {property.display_name}
            </Link>
          )
        : undefined,
      minWidth: 160,
      flex: 1,
      sortable: false,
      cellClassName: index === featureTypeProperties.length - 1 ? 'last-column-cell' : undefined,
      headerClassName: index === featureTypeProperties.length - 1 ? 'last-column-header' : undefined,
      valueGetter: (_value, row) => formatSubmissionPropertyValue(row.properties?.[property.name]),
      renderCell: (params) => (
        <Typography
          variant="body2"
          noWrap
          title={typeof params.value === 'string' ? params.value : ''}
          sx={{ width: '100%' }}>
          <PropertyValueDisplay
            value={params.row.properties?.[property.name]}
            submissionId={params.row.submission_id}
            pathResolvers={pathResolvers}
          />
        </Typography>
      )
    }));

    return [
      {
        field: 'is_secured',
        headerName: '',
        width: 30,
        minWidth: 30,
        sortable: false,
        filterable: false,
        disableColumnMenu: true,
        cellClassName: 'secured-column-cell',
        headerClassName: 'secured-column-header',
        renderCell: (params: GridCellParams) => {
          if (!params.value) {
            return null;
          }
          return (
            <Box sx={{ display: 'flex', alignItems: 'center', height: '100%', color: 'error.main', flexShrink: 0 }}>
              <Icon path={mdiLock} size={0.75} />
            </Box>
          );
        }
      },
      ...propertyColumns
    ];
  }, [featureTypeProperties, featureTypePropertiesPath, pathResolvers]);

  return (
    <CustomDataGrid
      rows={results}
      columns={columns}
      getRowId={(row) => row.uuid}
      onRowClick={onClick ? (params) => onClick(params.row) : undefined}
      disableRowSelectionOnClick
      disableColumnSelector
      disableColumnMenu
      hideFooter
      sortingOrder={['asc', 'desc']}
      sx={{
        minWidth: '100%',
        '& .MuiDataGrid-root': {
          border: 'none'
        },
        '& .secured-column-cell, & .secured-column-header': { pl: 1, justifyContent: 'center' },
        '& .last-column-cell, & .last-column-header': { pr: 1 }
      }}
    />
  );
};
