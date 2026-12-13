import { vi } from 'vitest';

// Compression caches the imported decoder across suites running in the same worker.
// Both suites must reset and configure the same function.
export const heicTo = vi.fn();
