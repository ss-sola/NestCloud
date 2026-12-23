export interface Route {
  id: string;
  method: string;
  path: string;
  file: string;
  line: number;
}
export interface Catalog {
  routes: Route[];
  warnings: string[];
}
export interface Graph {
  roots: string[];
  nodes: {
    id: string;
    name: string;
    file: string;
    line: number;
    service?: string;
    anonymous?: boolean;
    computationOnly?: boolean;
    kind?: 'queue' | 'worker';
  }[];
  edges: { from: string; to: string }[];
  warnings: string[];
}
