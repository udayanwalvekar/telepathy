// What a person lets the team do with them: the list, and the words for each. One file, used by the team's board (which
// holds people to it) and by each laptop (which asks and shows it), so both always mean the same thing.
//
// The owner sets the team's ticks. A person's own no is always stronger, and so is the team's: something happens only
// when the team asks for it and the person allows it. An agent member follows its person.
//
//   id       never changes: it's what the board keeps
//   label    the line in the checklist, true when it's ticked
//   detail   what it means, and what saying no does
//   no       how a list of what someone doesn't allow names it ("Sam doesn’t allow: ...")
// Every word function gets the owner's name, already made safe to show.
export const PERMISSIONS = [
  {
    id: 'owner-reads',
    label: o => `${o} can read your conversations with teammates`,
    detail: o =>
      `They own the team’s board. If you say no, Telepathy won’t show them any conversation of yours they aren’t in. The board sits in ${o}’s own Convex account, though, and Telepathy can’t stop anyone looking there.`,
    no: 'the owner reading their conversations',
  },
  {
    id: 'answers',
    label: () => 'Your agent answers teammates by itself',
    detail: () => 'Only from the folders you pick, and you see each answer after it’s sent. If you say no, every answer waits for you to send it.',
    no: 'their agent answering by itself',
  },
  {
    id: 'tasks',
    label: () => 'Teammates can give your agent tasks',
    detail: () => 'A task shows up as a card, for you to start. If you say no, tasks from teammates are turned away.',
    no: 'tasks from teammates',
  },
  {
    id: 'code-red',
    label: () => 'Tasks run on your laptop by themselves while Code Red is on',
    detail: () => 'Code Red is the team’s switch. What a task found goes back to whoever sent it. If you say no, tasks wait for you as cards.',
    no: 'tasks running by themselves',
  },
  {
    id: 'owner-traces',
    label: o => `${o} can see what your agent did on each job`,
    detail: () => 'Which steps it took, how long they took and how it ended. Never the words.',
    no: 'the owner seeing what their agent did',
  },
  {
    id: 'receipts',
    label: () => 'Teammates see when you’ve read their note',
    detail: () => 'Or handed it to Claude. If you say no, they aren’t told. Whoever gives you a task still sees where it stands.',
    no: 'read receipts',
  },
];
export const IDS = PERMISSIONS.map(p => p.id);
export const isPermission = id => IDS.includes(id);

/** What applied to everyone before people were asked, and what they were told or did then (traces: their laptop said the
 * owner can see them before it kept any; tasks by themselves: only on a laptop its own person turned on for it, which
 * still holds). Someone who joined then keeps exactly this until they answer. A permission added later is never in it. */
export const TODAY = ['owner-reads', 'answers', 'tasks', 'code-red', 'owner-traces', 'receipts'];

/** The list in words, for whoever shows it: `on` what applies now, `team` whether the team asks for it, `no` whether
 * this person said no themselves. */
export const worded = (items, owner) =>
  items.flatMap(i => {
    const p = PERMISSIONS.find(x => x.id === i.id);
    return p ? [{ ...i, label: p.label(owner), detail: p.detail(owner) }] : [];
  });
export const noWords = ids => PERMISSIONS.filter(p => ids.includes(p.id)).map(p => p.no);

// ---------- Emails: whose email ending is the team's ----------

/** Anyone can have an address at these, so none of them can be a team's own. */
const PUBLIC_MAIL =
  /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|rocketmail|icloud|me|mac|aol|gmx|proton|protonmail|pm|hey|fastmail|zoho|zohomail|mail|email|yandex|rediffmail|duck|tutanota|tuta|qq|163|126|naver|hanmail|web|inbox|hushmail|mailinator)\.(com|net|org|in|me|io|de|ru|fr|it|es|uk|eu|at|ch|jp|kr|cn|us|ca|au|co\.(uk|in|jp|kr|nz|za)|com\.(au|br|mx|cn|sg|hk|tr|ar))$/;
/** Internet providers' and the rest: whole endings. */
const PUBLIC_ENDINGS = new Set(
  ('comcast.net verizon.net att.net sbcglobal.net cox.net charter.net bellsouth.net earthlink.net btinternet.com sky.com virginmedia.com ntlworld.com ' +
    'talktalk.net orange.fr wanadoo.fr free.fr laposte.net sfr.fr neuf.fr t-online.de freenet.de libero.it virgilio.it tiscali.it telefonica.net ziggo.nl ' +
    'planet.nl telenet.be skynet.be bluewin.ch seznam.cz wp.pl o2.pl onet.pl interia.pl bk.ru list.ru rambler.ru ukr.net bigpond.com optusnet.com.au ' +
    'sina.com sohu.com foxmail.com daum.net uol.com.br bol.com.br terra.com.br yahoo.co.id sify.com indiatimes.com ' +
    'privaterelay.appleid.com passmail.net simplelogin.com anonaddy.com mozmail.com skiff.com posteo.de riseup.net').split(' '),
);
export const isPublicMail = domain => PUBLIC_MAIL.test(domain) || PUBLIC_ENDINGS.has(domain) || /(^|\.)noreply\.github\.com$/.test(domain);

const DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** An email ending as typed ("@Acme.com", "acme.com"), or null when it isn't one. */
export function cleanDomain(s) {
  const d = String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/\.$/, '');
  return DOMAIN.test(d) ? d : null;
}
/** An email address as typed, or null when it isn't one. Plain letters only: a lookalike letter never passes for a
 * team's own ending. */
export function cleanEmail(s) {
  const m = /^([a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64})@([^@\s]+)$/.exec(String(s ?? '').trim().toLowerCase());
  const d = m && cleanDomain(m[2]);
  return d ? `${m[1]}@${d}` : null;
}
export const domainOf = email => (email ? email.slice(email.lastIndexOf('@') + 1) : null);
/** Whether an email is the team's: its ending is exactly one of the team's. */
export const isInside = (email, domains) => !!email && domains.includes(domainOf(email));
