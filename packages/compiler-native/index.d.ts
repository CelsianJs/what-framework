export interface CompileOptions {
  filename?: string;
  generate?: 'dom' | 'ssr';
  hydratable?: boolean;
  production?: boolean;
  devMetadata?: boolean;
  autoSelector?: boolean;
  sourceMaps?: boolean;
  frameworkFile?: boolean;
}

export interface AutoSelectorRecord {
  source: string;
  comparison: string;
  line: number;
  column: number;
}

export interface CompileResult {
  handled: boolean;
  reason?: string | null;
  code?: string | null;
  map?: string | null;
  whatBuildsDom: boolean;
  autoSelectors: AutoSelectorRecord[];
}

export interface BatchInput {
  code: string;
  filename: string;
}

export interface NativeCompilerAddon {
  compile(code: string, options?: CompileOptions): CompileResult;
  compileBatch(inputs: BatchInput[], options?: CompileOptions): CompileResult[];
}

export function loadNativeCompiler(): NativeCompilerAddon | null;
export function compile(code: string, options?: CompileOptions): CompileResult;
export function compileBatch(inputs: BatchInput[], options?: CompileOptions): CompileResult[];
