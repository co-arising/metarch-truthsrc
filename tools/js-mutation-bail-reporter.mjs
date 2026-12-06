// Native node:test custom reporter that terminates the child process immediately
// on the first real test failure, eliminating wasted execution for killed mutants.
export default async function* bailOnFirstFailure(source) {
  for await (const event of source) {
    if (event.type === 'test:fail' && !event.data?.todo && !event.data?.skip) {
      const file = event.data?.file ?? '';
      const name = event.data?.name ?? '';
      yield `MUTANT_KILLED\t${file}\t${name}\n`;
      process.exit(42);
    }
  }
}
