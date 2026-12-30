import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // bcrypt (cost 12) + remote-free in-memory MongoDB can be slow on loaded machines
    testTimeout: 20000,
    hookTimeout: 240000,
  },
});
