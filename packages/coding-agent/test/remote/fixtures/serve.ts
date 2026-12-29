/**
 * `omp remote serve` as the command runs it, but on the port `PORT` names, or one of its own: a test learns the port
 * from the offer of the service's control socket, where it also pairs its phone.
 *
 *   PORT=0 bun test/remote/fixtures/serve.ts
 */
import { postmortem } from "@oh-my-pi/pi-utils";
import { serveRemote } from "../../../src/remote/service";

postmortem.installProcessHandlers();
await serveRemote(Number(Bun.env.PORT ?? 0));
