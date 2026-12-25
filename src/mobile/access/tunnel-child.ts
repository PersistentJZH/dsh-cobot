import { supervise } from './tunnel-guard.ts'

process.exitCode = await supervise(Number(process.argv[2])).catch(() => 1)
