import { createContext } from 'react';

/** False while the page a component belongs to stays mounted behind another page. A modal of a hidden
 *  page would block the visible one, so it closes until the page is shown again. */
export const PageVisibility = createContext(true);
