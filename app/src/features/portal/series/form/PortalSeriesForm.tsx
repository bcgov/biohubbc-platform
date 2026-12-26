import Box from '@mui/material/Box';
import FormHelperText from '@mui/material/FormHelperText';
import Stack from '@mui/material/Stack';
import { skipToken, useQuery } from '@tanstack/react-query';
import CustomAutocompleteFormik from 'components/fields/CustomAutocompleteFormik';
import { CustomMultiAutocompleteFormik } from 'components/fields/CustomMultiAutocompleteFormik';
import { SeriesDetailsFields } from 'components/series/SeriesDetailsFields';
import { useFormikContext } from 'formik';
import { useApi } from 'hooks/useApi';
import { useMemo } from 'react';
import { contributorQueryKeys } from 'utils/query-keys/contributor-query-keys';

export interface IPortalSeriesFormValues {
  /** The client id of the contributor the series belongs to; empty until one is selected, undefined once cleared. */
  clientId: string | undefined;
  name: string;
  description: string;
  /** The guids of the contributor's members to add to the series' team, in the order picked. */
  submitterGuids: string[];
}

interface IPortalSeriesFormProps {
  /** The client ids the contributor field offers. */
  contributorClientIds: string[];
  /** Whether the contributor is given and cannot be changed, as for a subseries, which takes its parent's. */
  isContributorFixed: boolean;
}

/**
 * Portal series fields: the contributor that owns the series, its name, its description, and the submitters to add to
 * its team. Rendered inside an `EditDialog`, which owns the Formik state. The submitters offered are the other members
 * of the chosen contributor, so choosing another contributor clears the ones picked. When the members cannot be loaded
 * the form says so and can still be submitted without submitters.
 *
 * @param {IPortalSeriesFormProps} props The contributors offered, and whether the contributor is fixed.
 * @returns {JSX.Element} The series form fields.
 */
export const PortalSeriesForm = (props: IPortalSeriesFormProps) => {
  const { contributorClientIds, isContributorFixed } = props;
  const api = useApi();
  const { values, setFieldValue } = useFormikContext<IPortalSeriesFormValues>();
  const { clientId } = values;

  const submittersQuery = useQuery({
    queryKey: contributorQueryKeys.submitters(clientId ?? ''),
    queryFn: clientId ? ({ signal }) => api.contributors.listContributorSubmitters(clientId, { signal }) : skipToken
  });

  const contributorOptions = useMemo(
    () =>
      contributorClientIds.map((contributorClientId) => ({ value: contributorClientId, label: contributorClientId })),
    [contributorClientIds]
  );
  // The submitters field copies its options into state whenever their identity changes, so they change only with the
  // data.
  const submitterOptions = useMemo(
    () =>
      (submittersQuery.data?.submitters ?? []).map((member) => ({
        value: member.user_guid,
        label: member.display_name ? `${member.display_name} (${member.user_identifier})` : member.user_identifier
      })),
    [submittersQuery.data]
  );

  return (
    <Stack gap={2} sx={{ pt: 1 }}>
      <CustomAutocompleteFormik<string>
        id="clientId"
        name="clientId"
        label="Contributor"
        required
        options={contributorOptions}
        disabled={isContributorFixed}
        onChange={() => setFieldValue('submitterGuids', [])}
      />
      <SeriesDetailsFields />
      <Box>
        <CustomMultiAutocompleteFormik
          id="submitterGuids"
          name="submitterGuids"
          label="Submitters"
          chipVisible
          filterLimit={50}
          options={submitterOptions}
          disabled={!clientId}
          loading={submittersQuery.isFetching}
        />
        {submittersQuery.error && <FormHelperText error>{submittersQuery.error.message}</FormHelperText>}
      </Box>
    </Stack>
  );
};
