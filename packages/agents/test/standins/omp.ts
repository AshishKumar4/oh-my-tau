/** A stand-in for an omp that is not Omoi, in `--mode rpc`: the pi stand-in in omp's dialect. */
process.env.STANDIN_DIALECT = "omp";
await import("./pi");
