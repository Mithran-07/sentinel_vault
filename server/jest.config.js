// Explicit profiles exclude standalone live-server phase scripts.
const profile = process.env.CP1A_PROFILE || 'unit';
const unit = ['crypto','config','kms','audit-chain','error-handler','user-lifecycle-logic','test-prisma-guard','csrf-protection'];
const matches = {
 unit: unit.map(n => `<rootDir>/src/__tests__/unit/${n}.test.ts`),
 database: ['auth-tokens','audit-integrity','replay-protection'].map(n => `<rootDir>/src/__tests__/unit/${n}.test.ts`).concat(['<rootDir>/src/__tests__/isolated-db/*.test.ts']),
 baseline: ['<rootDir>/src/__tests__/cp1a/*.test.ts'],
 'cp1c': ['<rootDir>/src/__tests__/cp1c/*.test.ts'],
 'auth-regression': ['<rootDir>/src/__tests__/cp1b/*.test.ts'],
};
if (!matches[profile]) throw new Error('Unknown CP1A_PROFILE');
module.exports = {testEnvironment:'node', testMatch:matches[profile], setupFiles:['<rootDir>/test-support/setup.cjs'], testTimeout:30000, maxWorkers:1,
 transform:{'^.+\\.[tj]sx?$':['ts-jest',{tsconfig:{allowJs:true,jsx:'react'}}]}, transformIgnorePatterns:['node_modules/(?!(@scure|@noble)/)']};
