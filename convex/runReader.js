// Whose work a person may see in a trace. The two questions it asks are handed in (convex/traces.ts), so a test can answer
// them itself.

/**
 * What `me` ({ pid, role }) may see of what laptops did, each answer looked up once:
 *   run(r)      this person's work in this conversation
 *   asOwner(by) what the owner sees of a person beyond what whoever asked them does: that a question was left on a card,
 *               or taken and not answered yet. Asked about no conversation, so one the owner is in doesn't make it a yes.
 * mayRead(ctx, me, thread): may they read that conversation? ownerSeesRuns(ctx, me, { by, thread }): may the owner see that
 * person's work? Only ever asked for the owner, about someone else: nobody's own work, or a teammate's answer to them,
 * hangs on it.
 * @param {any} ctx
 * @param {{ pid: string, role: string }} me
 * @param {{ mayRead: (ctx: any, me: any, thread: string) => Promise<boolean>, ownerSeesRuns: (ctx: any, me: any, run: { by: string, thread: string }) => Promise<boolean> }} ask
 */
export function runReader(ctx, me, { mayRead, ownerSeesRuns }) {
  /** @type {Map<string, Promise<boolean>>} */
  const known = new Map();
  /** @param {string} key @param {() => Promise<boolean>} find @returns {Promise<boolean>} */
  const once = (key, find) => {
    const had = known.get(key);
    if (had) return had;
    const found = find();
    known.set(key, found);
    return found;
  };
  return {
    /** @param {{ by: string, thread: string }} r */
    run: r =>
      once(`${r.by} ${r.thread}`, async () => (await mayRead(ctx, me, r.thread)) && (me.role !== 'owner' || r.by === me.pid || (await ownerSeesRuns(ctx, me, { by: r.by, thread: r.thread })))),
    /** @param {string} by */
    asOwner: by => once(by, async () => me.role === 'owner' && (by === me.pid || (await ownerSeesRuns(ctx, me, { by, thread: '' })))),
  };
}
