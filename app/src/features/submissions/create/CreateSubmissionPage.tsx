import { Box, Paper, Stack } from '@mui/material';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { PrimaryButton } from 'components/button/PrimaryButton';
import { SecondaryButton } from 'components/button/SecondaryButton';
import { CREATE_SUBMISSION_INITIAL_VALUES } from 'constants/submission';
import { useQueryClient } from '@tanstack/react-query';
import { Formik, FormikProps } from 'formik';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { AdminPageLayout } from 'layouts/AdminPageLayout';
import { useRef, useState } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';
import { uploadMultipartTar } from 'utils/submission-upload-utils';
import { CreateSubmissionForm } from './form/CreateSubmissionForm';
import { ICreateSubmissionForm } from './form/CreateSubmissionForm.interface';
import { SubmissionYupSchema } from './form/CreateSubmissionYupSchema';

/**
 * Create a submission for the selected contributor or token default and upload its archive.
 *
 * @returns The submission creation page.
 */
export const CreateSubmissionPage = () => {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const bioHubApi = useApi();
  const queryClient = useQueryClient();
  const dialogContext = useDialogContext();
  const navigate = useNavigate();

  const formikRef = useRef<FormikProps<ICreateSubmissionForm>>(null);

  /**
   * Upload a user-provided TAR archive as a multipart submission upload.
   *
   * @param values Contributor, series, submission details, and archive file.
   * @returns Resolves after upload completion or displaying the request error.
   */
  const handleSubmit = async (values: ICreateSubmissionForm) => {
    setIsSubmitting(true);

    const { file, clientId, series, ...submission } = values;
    const selectedClientId = clientId.trim();

    try {
      // Request pre-signed upload URLs for multipart upload
      const uploadResponse = await bioHubApi.submissions.getSubmissionUploadUrls({
        ...submission,
        ...(selectedClientId ? { client_id: selectedClientId } : {}),
        seriesId: series?.series_id ?? null,
        bytes: file.size,
        archiveFormat: file.name.toLowerCase().endsWith('.tar.gz') ? 'tar.gz' : 'tar'
      });

      // Client follows backend-provided multipart instructions:
      // - `presignedUrls` already include server-assigned part numbers.
      // - each part includes an exact `partSizeBytes` instruction.
      // Upload TAR file in multiple parts
      const parts = await uploadMultipartTar(uploadResponse.presignedUrls, file);

      // Mark upload as complete
      await bioHubApi.submissions.completeSubmissionUpload(
        uploadResponse.uploadId,
        uploadResponse.s3UploadId,
        uploadResponse.key,
        parts
      );
      void refreshChangedQueries(queryClient, changedQueryKeys.submissionCreated());

      dialogContext.setSnackbar({
        snackbarMessage: `Successfully submitted "${values.name}"`,
        open: true
      });
    } catch (error) {
      console.error('Submission error:', error);
      dialogContext.setSnackbar({
        snackbarMessage: (error as APIError).message,
        open: true
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  /**
   * Leave the form for the submissions list.
   *
   * @returns {void}
   */
  const handleCancel = () => {
    navigate('/admin/submissions');
  };

  return (
    <AdminPageLayout
      breadcrumbs={
        <Breadcrumbs aria-label="new submission breadcrumb">
          <Link component={RouterLink} to="/admin" underline="hover" color="inherit">
            Administration
          </Link>
          <Link component={RouterLink} to="/admin/submissions" underline="hover" color="inherit">
            Submissions
          </Link>
          <Typography variant="inherit" color="text.primary" aria-current="page">
            New Submission
          </Typography>
        </Breadcrumbs>
      }
      title="New Submission"
      tabs={[
        {
          value: 'details',
          label: 'Details',
          id: 'new-submission-details-tab',
          ariaControls: 'new-submission-details-panel'
        }
      ]}
      activeTab="details"
      onTabChange={() => {}}
      buttons={
        <Stack gap={1} flexDirection="row">
          <SecondaryButton disabled={isSubmitting} onClick={handleCancel}>
            Cancel
          </SecondaryButton>
          <PrimaryButton loading={isSubmitting} onClick={() => formikRef.current?.submitForm()}>
            Submit
          </PrimaryButton>
        </Stack>
      }>
      <Formik
        innerRef={formikRef}
        initialValues={CREATE_SUBMISSION_INITIAL_VALUES}
        validationSchema={SubmissionYupSchema}
        validateOnBlur
        validateOnChange={false}
        enableReinitialize
        onSubmit={handleSubmit}>
        {(formikProps) => (
          <Paper
            role="tabpanel"
            id="new-submission-details-panel"
            aria-labelledby="new-submission-details-tab"
            sx={{ py: 2, px: 3 }}>
            <Box my={3}>
              <CreateSubmissionForm />
            </Box>
            <Stack gap={1} flexDirection="row" flex="1 1 auto" justifyContent="flex-end">
              <SecondaryButton disabled={isSubmitting} onClick={handleCancel}>
                Cancel
              </SecondaryButton>
              <PrimaryButton loading={isSubmitting} onClick={formikProps.submitForm}>
                Submit
              </PrimaryButton>
            </Stack>
          </Paper>
        )}
      </Formik>
    </AdminPageLayout>
  );
};
