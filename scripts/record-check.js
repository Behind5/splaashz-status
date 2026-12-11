'use strict';
const { handleCheck } = require('../functions/recordCheck/index.js');
async function main() {
  const status = process.argv[2];
  const ms = Number(process.argv[3]);
  const http = Number(process.argv[4]);
  const key = process.env.CHECKER_KEY;
  const result = await handleCheck({ status, ms, http, key });
  console.log(JSON.stringify(result.payload));
  process.exit(result.httpStatus === 200 ? 0 : 1);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
