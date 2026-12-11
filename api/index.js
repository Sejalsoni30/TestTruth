const vercelMod = require('../backend/dist/vercel.js');

const handler = vercelMod.default || vercelMod;

module.exports = handler;
