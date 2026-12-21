// What setup tells the team's project about itself, with the deployment's own key (only whoever deployed it can):
// the team's name, and the exact Telepathy package teammates install, which the invite page names.
import { v } from 'convex/values';
import { internalMutation, internalQuery } from './_generated/server';
import { getSetting, refuse, setSetting } from './lib';
import { TELEPATHY_PACKAGE, TELEPATHY_VERSION, okInstall } from './version';

export const defaultInstall = () => `${TELEPATHY_PACKAGE}@${TELEPATHY_VERSION}`;

export const configure = internalMutation({
  args: { team: v.optional(v.string()), install: v.optional(v.string()) },
  handler: async (ctx, a) => {
    if (a.team !== undefined) {
      const name = a.team.trim().replace(/\s+/g, ' ');
      if (!name || name.length > 80) throw refuse('bad-request', 'A team name is 1 to 80 characters');
      await setSetting(ctx, 'team_name', name);
    }
    if (a.install !== undefined) {
      if (!okInstall(a.install))
        throw refuse(
          'bad-request',
          'Teammates can only be told to install @udayanwalvekar/telepathy@<version> or github:udayanwalvekar/telepathy#<full commit>',
        );
      await setSetting(ctx, 'install', a.install);
    }
    return { ok: true };
  },
});

/** For the invite page: which package teammates run. Nothing about the team. */
export const joinInfo = internalQuery({
  args: {},
  handler: async ctx => {
    const install = await getSetting<string>(ctx, 'install', defaultInstall());
    return { install: okInstall(install) ? install : defaultInstall(), version: TELEPATHY_VERSION };
  },
});
