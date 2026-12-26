import { ISeriesOption } from 'interfaces/useSeriesApi.interface';

export interface ICreateSubmissionForm {
  clientId: string;
  /** The series the submission will be filed in, one of the contributor's; null for none. */
  series: ISeriesOption | null;
  name: string;
  description: string;
  comment: string;
  file: File; // raw .tar or .tar.gz submission archive
}
