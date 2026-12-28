/** The product mark of one CLI. Kept apart from the adapter contract so that the mobile app can load it alone. */
export type ToolIconDeclaration = {
  /** The adapter id the icon belongs to. */
  toolId: string;
  light: string;
  dark?: string;
  fit?: 'contain' | 'cover';
  /** Draws the mark on a light tile in both themes. */
  tile?: 'light';
  scale?: number;
  source: string;
};
