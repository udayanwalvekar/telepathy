/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as board from "../board.js";
import type * as boardPage from "../boardPage.js";
import type * as codeRed from "../codeRed.js";
import type * as consent from "../consent.js";
import type * as crons from "../crons.js";
import type * as devtools from "../devtools.js";
import type * as digest from "../digest.js";
import type * as http from "../http.js";
import type * as joinPage from "../joinPage.js";
import type * as lib from "../lib.js";
import type * as limits from "../limits.js";
import type * as messages from "../messages.js";
import type * as permissions from "../permissions.js";
import type * as projects from "../projects.js";
import type * as rules from "../rules.js";
import type * as runReader from "../runReader.js";
import type * as runs from "../runs.js";
import type * as secrets from "../secrets.js";
import type * as setup from "../setup.js";
import type * as spans from "../spans.js";
import type * as speakUp from "../speakUp.js";
import type * as talks from "../talks.js";
import type * as tasks from "../tasks.js";
import type * as team from "../team.js";
import type * as traces from "../traces.js";
import type * as version from "../version.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  board: typeof board;
  boardPage: typeof boardPage;
  codeRed: typeof codeRed;
  consent: typeof consent;
  crons: typeof crons;
  devtools: typeof devtools;
  digest: typeof digest;
  http: typeof http;
  joinPage: typeof joinPage;
  lib: typeof lib;
  limits: typeof limits;
  messages: typeof messages;
  permissions: typeof permissions;
  projects: typeof projects;
  rules: typeof rules;
  runReader: typeof runReader;
  runs: typeof runs;
  secrets: typeof secrets;
  setup: typeof setup;
  spans: typeof spans;
  speakUp: typeof speakUp;
  talks: typeof talks;
  tasks: typeof tasks;
  team: typeof team;
  traces: typeof traces;
  version: typeof version;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
