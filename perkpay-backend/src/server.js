// Local development entry point only. Vercel does NOT use this file —
// it imports src/app.js directly through api/index.js instead, since
// serverless functions can't call app.listen().
const app = require('./app');

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`PerkPay API running on http://localhost:${PORT}`));
