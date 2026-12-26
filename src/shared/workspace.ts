/** What the start page shows for one Workspace. A type, not an interface, so it can type a row of the list's table. */
export type WorkspaceRecord = {
  id: string;
  name: string;
  /** The Template the app started from, or null until the Agent starts it (ADR 0018). */
  template: string | null;
  /** ISO 8601, as are the times below. */
  createdAt: string;
  /** When a Turn, or the Developer's own save, last changed the app. */
  changedAt: string;
  /** When the app was last published, or null if it never has been. */
  publishedAt: string | null;
};
