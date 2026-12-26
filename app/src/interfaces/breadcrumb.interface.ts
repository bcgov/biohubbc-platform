/** One crumb of a breadcrumb trail: a link when it has a destination, plain text otherwise. */
export interface IBreadcrumbItem {
  /** Stable React key, unique within the trail. */
  key: string;
  label: string;
  /** Where the crumb links to; omitted for the current page, and for a page the user cannot open. */
  to?: string;
}
