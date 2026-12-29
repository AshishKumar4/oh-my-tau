/**
 * `omp remote serve` as the command runs it, but on a port of its own: a test learns the port from the offer of the
 * service's control socket, where it also pairs its phone.
 *
 *   bun test/remote/fixtures/serve.ts
 */
import { postmortem } from "@oh-my-pi/pi-utils";
import { serveRemote } from "../../../src/remote/service";

postmortem.installProcessHandlers();
await serveRemote(0);
