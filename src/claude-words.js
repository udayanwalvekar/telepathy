// What Claude Code says, as a run's error, when the login it was started with doesn't work: signed out, expired, revoked or
// refused. One list, for every place that acts on it: the next ccd account, a task given back, the card that says what to do.
// Only ever read in a result that is an error, never in an answer.
export const LOGIN_DEAD =
  /not logged in|run \/login|failed to authenticate|api error: 401|authentication_error|invalid bearer token|oauth (access )?token/i;
