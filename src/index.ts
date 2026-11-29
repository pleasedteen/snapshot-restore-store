import { main } from './cli';

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: Error) => {
    process.stderr.write(`致命错误: ${err.message}\n`);
    process.exit(1);
  });
