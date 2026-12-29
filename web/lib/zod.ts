import { z } from "zod";

// Zod otherwise probes for eval, which our Content-Security-Policy blocks and logs.
z.config({ jitless: true });

export { z };
