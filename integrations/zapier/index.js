// The Zapier CLI loads this file (package.json "main"). `npm run build` compiles src/ to dist/ first
// (`_zapier-build` runs it before a push).
module.exports = require('./dist/index.js').default;
