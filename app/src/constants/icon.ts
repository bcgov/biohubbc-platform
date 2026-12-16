import {
  mdiCheck,
  mdiCommentTextOutline,
  mdiDatabaseLockOutline,
  mdiEmailOpenOutline,
  mdiPackageVariantClosedCheck,
  mdiTagOutline,
  mdiUploadOutline
} from '@mdi/js';

export const TICKET_TIMELINE_ICONS = {
  open: mdiEmailOpenOutline,
  closed: mdiCheck,
  comment: mdiCommentTextOutline,
  data_request: mdiDatabaseLockOutline,
  upload: mdiUploadOutline,
  data_release: mdiPackageVariantClosedCheck,
  tag: mdiTagOutline
} as const;
