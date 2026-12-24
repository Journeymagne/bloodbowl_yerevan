import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { HOSTILE, assertCspSafe, assertDictionaryCovers, assertStyled, document, mount } from "./helpers/ui.mjs";
import { assertContrast, valuesOf } from "./helpers/contrast.mjs";
import { el, fireEvent } from "./helpers/fake-dom.mjs";
import { installFakeApi } from "./helpers/fake-api.mjs";
import { initLocale } from "../src/core/i18n.mjs";

const api = installFakeApi();
document.body.appendChild(el(document, "section", { id: "app-view" }));
globalThis.location = { hash: "#/login" };
const { loginMarkup, problemText, renderLogin, submitAuth } = await import("../src/screens/auth/login.mjs");
const { renderPasswordMeter } = await import("../src/screens/auth/password-meter.mjs");
const { renderCrest } = await import("../src/shell/crest.mjs");
const { state } = await import("../src/core/state.mjs");
const { view } = await import("../src/core/view.mjs");
const { releaseCurrentScreen } = await import("../src/core/screen-lifecycle.mjs");

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const empty = { mode: "login", login: "", password: "", telegram: "", repeat: "", show: false, touched: false, forgotOpen: false, pending: false, error: null };
const SHEETS = ["src/screens/auth/login.css", "src/shell/crest.css", "text-field.css", "button.css", "segmented-control.css", "callout.css"];
const OFFLINE = "No connection to the server. Check the internet and try again.";
const NO_ANSWER = "The server did not answer. Try again in a minute.";

test("signing in: two fields, a button that waits for both, the password help and the way to register", () => {
  const fragment = mount(loginMarkup(empty));
  assert.equal(fragment.querySelector("h1").textContent, "Sign in to your account");
  assert.equal(fragment.querySelector('[aria-current="page"]').getAttribute("href"), "#/login");
  assert.equal(fragment.querySelector("#auth-login").getAttribute("autocomplete"), "username");
  assert.equal(fragment.querySelector("#auth-login").getAttribute("autocapitalize"), "none", "a login is typed as it is");
  assert.equal(fragment.querySelector("#auth-login").getAttribute("autocorrect"), "off");
  assert.equal(fragment.querySelector("#auth-password").getAttribute("type"), "password");
  assert.equal(fragment.querySelector("#auth-password").getAttribute("autocomplete"), "current-password");
  assert.ok(fragment.querySelector('[data-auth-form] button[type="submit"]').hasAttribute("disabled"));
  assert.equal(fragment.querySelector('[aria-controls="auth-forgot"]').getAttribute("aria-expanded"), "false");
  assert.ok(fragment.querySelector('a[href="#/register"]'));
  assert.equal(fragment.querySelector("#auth-telegram"), null);
  assertCspSafe(fragment);
  assertStyled(fragment, ...SHEETS);
  assert.equal(mount(loginMarkup({ ...empty, login: "coach", password: "x" })).querySelector('button[type="submit"]').hasAttribute("disabled"), false);
});

test("a refused sign-in keeps what was typed and says why, on both fields", () => {
  const fragment = mount(loginMarkup({ ...empty, login: "felstell", password: "qwerty", error: { text: "Wrong username or password.", fields: ["login", "password"] } }));
  assert.equal(fragment.querySelector('[role="alert"]').textContent, "Wrong username or password.");
  assert.equal(fragment.querySelector("#auth-login").getAttribute("aria-invalid"), "true");
  assert.equal(fragment.querySelector("#auth-password").getAttribute("aria-invalid"), "true");
  assert.equal(fragment.querySelector("#auth-login").getAttribute("value"), "felstell");
  // The alert says it once: the fields are marked, not given a line each.
  assert.equal(fragment.querySelector(".g-field__error"), null);
  assertStyled(fragment, ...SHEETS);
});

test("the form is titled «Sign in to your account» / «Coach registration», and the username field is not called the same as the tab (M1, 4)", () => {
  const titles = () => ["login", "register"].map((mode) => mount(loginMarkup({ ...empty, mode })).querySelector("h1.g-auth__title").textContent);
  assert.deepEqual(titles(), ["Sign in to your account", "Coach registration"]);
  const fragment = mount(loginMarkup(empty));
  assert.equal(fragment.querySelector('label[for="auth-login"]').textContent, "Username");
  assert.equal(fragment.querySelector('.g-seg__item[href="#/login"]').textContent, "Login", "the tab keeps its name");
  initLocale("ru");
  try {
    assert.deepEqual(titles(), ["Вход в аккаунт", "Регистрация тренера"]);
  } finally {
    initLocale("en");
  }
});

test("a refusal on sign-in leads with the «!» sign (LoginError)", () => {
  const fragment = mount(loginMarkup({ ...empty, login: "felstell", password: "qwerty", error: { text: "Wrong username or password.", fields: ["login", "password"] } }));
  assert.ok(fragment.querySelector('[role="alert"] .g-callout__icon svg.g-icon'));
  assert.equal(mount(loginMarkup(empty)).querySelector('[role="alert"] .g-callout__icon'), null, "nothing to lead with until a try is refused");
  assertStyled(fragment, ...SHEETS);
});

test("the pitch is 52px on a desk (DeskLogin) and the strength bars take the whole width with the word under them (M1, 4–5)", () => {
  assert.ok(valuesOf("src/screens/auth/login.css", ".g-auth__pitch", "font").includes("700 52px/1.05 var(--font-display)"));
  assert.deepEqual(valuesOf("src/screens/auth/login.css", ".g-meter", "grid-template-columns"), ["repeat(3, minmax(0, 1fr))"]);
  assert.deepEqual(valuesOf("src/screens/auth/login.css", ".g-meter__label", "grid-column"), ["1 / -1"]);
});

test("registering asks for a contact and a repeat, and shows its rules only after the first try", () => {
  const form = { ...empty, mode: "register", login: "ab", telegram: "@ab", password: "abc", repeat: "abd" };
  const quiet = mount(loginMarkup(form));
  assert.ok(quiet.querySelector("#auth-telegram") && quiet.querySelector("#auth-repeat"));
  assert.equal(quiet.querySelector(".g-field__error"), null);
  assert.equal(quiet.querySelector('button[type="submit"]').hasAttribute("disabled"), false);
  assert.equal(quiet.querySelector("#auth-repeat").getAttribute("autocomplete"), "new-password");
  const told = mount(loginMarkup({ ...form, touched: true }));
  assert.deepEqual(told.querySelectorAll(".g-field__error").map((node) => node.textContent), [
    "Username must be at least 3 characters.", "Format: @username, at least 5 characters after @",
    "Password must be at least 4 characters.", "Passwords do not match",
  ]);
  assertStyled(told, ...SHEETS);
});

// K10b: a toggle that also renamed itself would be read as "Hide, pressed". One name, and the state says the rest.
test("Show turns both password fields into text, and only its pressed state changes", () => {
  const hidden = mount(loginMarkup({ ...empty, mode: "register" }));
  const toggle = hidden.querySelector("[data-toggle-password]");
  assert.equal(toggle.getAttribute("type"), "button");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(toggle.textContent, "Show password");
  const shown = mount(loginMarkup({ ...empty, mode: "register", show: true }));
  assert.deepEqual(["#auth-password", "#auth-repeat"].map((id) => shown.querySelector(id).getAttribute("type")), ["text", "text"]);
  assert.equal(shown.querySelector("[data-toggle-password]").getAttribute("aria-pressed"), "true");
  assert.equal(shown.querySelector("[data-toggle-password]").textContent, "Show password");
  assertStyled(shown, ...SHEETS);
});

test("the strength meter has three steps and words for them", () => {
  const steps = ["", "abc", "abcd", "abcdefgh"].map((password) => mount(renderPasswordMeter(password)));
  assert.deepEqual(steps.map((fragment) => fragment.querySelector(".g-meter").getAttribute("class")),
    ["g-meter g-meter--0", "g-meter g-meter--1", "g-meter g-meter--2", "g-meter g-meter--3"]);
  assert.deepEqual(steps.map((fragment) => fragment.querySelector(".g-meter__label").textContent), ["", "Too short", "Fair", "Strong"]);
  assert.ok(steps[1].querySelectorAll(".g-meter__bar").every((bar) => bar.getAttribute("aria-hidden") === "true"));
  for (const fragment of steps) assertStyled(fragment, "src/screens/auth/login.css");
});

test("what was typed is escaped", () => {
  const fragment = mount(loginMarkup({ ...empty, login: HOSTILE }));
  assert.equal(fragment.querySelector("img"), null);
  assert.equal(fragment.querySelector("#auth-login").getAttribute("value"), HOSTILE);
});

test("the server's refusals land on the fields they are about", async () => {
  const form = { ...empty, login: "felstell", password: "qwerty" };
  api.reply("POST /api/auth/login", 401, { error: { code: "WRONG_LOGIN_OR_PASSWORD", params: {}, message: "x" } });
  assert.deepEqual((await submitAuth(form)).fields, ["login", "password"]);
  api.reply("POST /api/auth/login", 429, { error: { code: "TOO_MANY_LOGIN_ATTEMPTS", params: {}, message: "x" }, retryAfterSeconds: 30 });
  assert.match((await submitAuth(form)).text, /30/);
  // The server's window is a quarter of an hour: its first refusal says 899 seconds.
  api.reply("POST /api/auth/login", 429, { error: { code: "TOO_MANY_LOGIN_ATTEMPTS", params: {}, message: "x" }, retryAfterSeconds: 899 });
  assert.deepEqual(await submitAuth(form), { text: "Too many attempts for this username. Try again in 15 min.", fields: [] });
  api.reply("POST /api/auth/register", 409, { error: { code: "LOGIN_ALREADY_REGISTERED", params: {}, message: "x" } });
  assert.deepEqual((await submitAuth({ ...form, mode: "register", telegram: "felstell", repeat: "qwerty" })).fields, ["login"]);
  assert.deepEqual(api.calls.at(-1).body, { login: "felstell", password: "qwerty", telegram: "@felstell" });
  api.fail("POST /api/auth/login");
  assert.equal((await submitAuth(form)).text, OFFLINE);
  api.assertAnswered();
});

test("a registration refused for a length says which, on the field it is about; one refused for too many says when to try again", async () => {
  const form = { ...empty, mode: "register", login: "felstell", password: "qwerty", repeat: "qwerty", telegram: "felstell" };
  const refuse = (status, code, params = {}, more = {}) => api.reply("POST /api/auth/register", status, { error: { code, params, message: "x" }, ...more });
  refuse(400, "LOGIN_TOO_LONG", { limit: 64 });
  assert.deepEqual(await submitAuth(form), { text: "Username must be at most 64 characters.", fields: ["login"] });
  refuse(400, "TELEGRAM_TOO_LONG", { limit: 100 });
  assert.deepEqual(await submitAuth(form), { text: "Telegram contact must be at most 100 characters.", fields: ["telegram"] });
  refuse(429, "TOO_MANY_REGISTRATIONS", {}, { retryAfterSeconds: 899 });
  assert.deepEqual(await submitAuth(form), { text: "Too many new accounts in a short time. Try again in 15 min.", fields: [] });
  refuse(429, "TOO_MANY_REGISTRATIONS", {}, { retryAfterSeconds: 30 });
  assert.deepEqual(await submitAuth(form), { text: "Too many new accounts in a short time. Try again in 30 s.", fields: [] });
  refuse(429, "TOO_MANY_REGISTRATIONS");
  assert.deepEqual(await submitAuth(form), { text: "Too many new accounts in a short time. Try again shortly.", fields: [] });
  api.assertAnswered();
});

// Task 2 carry (b): a proxy's 502 while the server restarts has no code, and is no lost connection either.
test("an answer that is no answer says the server did not answer", async () => {
  api.reply("POST /api/auth/login", 502, {});
  assert.deepEqual(await submitAuth({ ...empty, login: "felstell", password: "qwerty" }), { text: NO_ANSWER, fields: [] });
});

test("a successful sign-in hands over to the session", async () => {
  api.reply("POST /api/auth/login", 200, { token: "new", user: { id: "u1", login: "felstell" } });
  api.reply("GET /api/auth/me", 200, { user: { id: "u1", login: "felstell", preferences: {} } });
  api.reply("GET /api/teams", 200, { teams: [] });
  assert.equal(await submitAuth({ ...empty, login: "felstell", password: "right" }), null);
  assert.equal(api.items.get("gata-league-auth-token"), "new");
  assert.equal(state.auth.currentUser.login, "felstell");
});

// Task 2 carry (a): the 2.x modal closed here and left a guest with no word. The token stays, and the next load reads it.
test("a sign-in that went through while the account could not be read keeps the token and says so", async () => {
  for (const [name, answer, text] of [
    ["offline", () => api.fail("GET /api/auth/me"), OFFLINE],
    ["a 500", () => api.reply("GET /api/auth/me", 500, { error: { code: "SERVER_ERROR", params: {}, message: "x" } }), NO_ANSWER],
  ]) {
    api.reset();
    state.auth.currentUser = null;
    api.reply("POST /api/auth/login", 200, { token: "kept", user: { id: "u1", login: "felstell" } });
    answer();
    api.reply("GET /api/teams", 200, { teams: [] });
    const said = await submitAuth({ ...empty, login: "felstell", password: "right" });
    assert.equal(said.text, text, name);
    assert.equal(said.sub, "You are signed in: reloading the page opens your account.", name);
    assert.deepEqual(said.fields, [], name);
    assert.equal(api.items.get("gata-league-auth-token"), "kept", name);
    assert.equal(state.auth.currentUser, null, name);
    const drawn = mount(loginMarkup({ ...empty, error: said }));
    assert.equal(drawn.querySelector('[role="alert"] .g-callout__sub').textContent, said.sub, name);
  }
});

// I1: the 2.x path read any answer to the POST as success; a session /me then refuses is no sign-in.
test("a sign-in the session refuses straight after is said, and the account made is remembered", async () => {
  const NOT_AUTHORIZED = { error: { code: "NOT_AUTHORIZED", params: {}, message: "x" } };
  for (const [name, answer] of [
    ["/me says no one", () => { api.reply("GET /api/auth/me", 200, { user: null }); api.reply("GET /api/teams", 200, { teams: [] }); }],
    ["a 401", () => { api.reply("GET /api/auth/me", 401, NOT_AUTHORIZED); api.reply("GET /api/teams", 401, NOT_AUTHORIZED); }],
  ]) {
    api.reset();
    state.auth.currentUser = null;
    api.reply("POST /api/auth/login", 200, { token: "dead", user: { id: "u1", login: "felstell" } });
    api.reply("POST /api/auth/register", 201, { token: "dead", user: { id: "u1", login: "felstell" } });
    answer();
    assert.deepEqual(await submitAuth({ ...empty, login: "felstell", password: "right" }), { text: NO_ANSWER, fields: [] }, name);
    assert.equal(api.items.has("gata-league-auth-token"), false, name);
    assert.deepEqual(await submitAuth({ ...empty, mode: "register", login: "felstell", password: "right", repeat: "right", telegram: "felstell" }),
      { text: NO_ANSWER, fields: [], created: true }, `${name}: registered`);
    api.assertAnswered();
  }
});

test("every rule a registration can break has its words", () => {
  for (const [code, text] of [
    ["LOGIN_TOO_SHORT", "Username must be at least 3 characters."], ["TELEGRAM_REQUIRED", "Telegram contact is required."],
    ["LOGIN_TOO_LONG", "Username must be at most 64 characters."],
    ["TELEGRAM_FORMAT", "Format: @username, at least 5 characters after @"], ["PASSWORD_TOO_SHORT", "Password must be at least 4 characters."],
    ["PASSWORDS_DIFFER", "Passwords do not match"],
  ]) assert.equal(problemText(code), text, code);
});

test("the crest is decoration drawn by the palette, not by colours in the markup", () => {
  const svg = mount(renderCrest({ size: "lg" })).querySelector("svg.g-crest.g-crest--lg");
  assert.equal(svg.getAttribute("aria-hidden"), "true");
  assert.equal(svg.walk().some((node) => node.nodeType === 1 && /#[0-9a-f]{3,6}/i.test(node.getAttribute("fill") ?? "")), false);
  for (const size of ["sm", "md", "lg"]) assertStyled(mount(renderCrest({ size })), "src/shell/crest.css");
  assert.throws(() => renderCrest({ size: "xl" }), /size/);
});

test("the sign-in modal is gone from the page and from the code", () => {
  assert.doesNotMatch(read("index.html"), /auth-modal/);
  assert.equal(existsSync(new URL("../src/components/auth-modal.mjs", import.meta.url)), false);
  for (const name of readdirSync(new URL("../src/", import.meta.url), { recursive: true }).filter((file) => file.endsWith(".css"))) {
    assert.doesNotMatch(read(`src/${name}`), /\.auth-(modal|dialog|backdrop|account|error|form)|auth-open/, name);
  }
  const imports = read("src/styles.css");
  for (const sheet of ["screens/auth/login.css", "shell/crest.css"]) assert.ok(imports.includes(`@import url("${sheet}");`), sheet);
});

test("the screen's small print is readable in every palette, on a phone and on a wide screen", () => {
  const sheet = "src/screens/auth/login.css";
  const colour = (selector, at = 0) => {
    const value = valuesOf(sheet, selector, "color")[at];
    assert.ok(value, `${selector} has no colour ${at}`);
    return value;
  };
  for (const selector of [".g-auth__tagline", ".g-auth__point-desc"]) assertContrast(colour(selector), ["--header"], 4.5, { what: selector });
  for (const selector of [".g-auth__switch", ".g-auth__note", ".g-auth__link", ".g-auth__show",
    ".g-auth__forgot-toggle", ".g-auth__forgot", ".g-meter__label"]) {
    assertContrast(colour(selector), ["--surface-2", "--surface"], 4.5, { what: selector });
  }
});

test("every key the screen asks for is in both dictionaries", () => {
  assertDictionaryCovers("src/screens/auth/login.mjs", "src/screens/auth/password-meter.mjs", "src/data/session.mjs");
});

// ---------------------------------------------------------------------------
// The screen: what it holds between keystrokes, and what it forgets
// ---------------------------------------------------------------------------

const input = (id, value) => {
  const field = view.querySelector(`#${id}`);
  field.value = value;
  fireEvent(field, "input");
};
const submitButton = () => view.querySelector('[data-auth-form] button[type="submit"]');
const settle = () => new Promise((resolve) => setImmediate(resolve));
const posts = (path) => api.calls.filter((call) => call.key === `POST ${path}`).length;
/** The screen at `hash`, on a site whose registration is `registration`: open, closed, or — with null — not saying. */
function signingIn(hash = "#/login", registration = { open: true }) {
  api.reset();
  state.auth.currentUser = null;
  globalThis.location.hash = hash;
  if (registration) api.reply("GET /api/auth/registration", 200, registration);
  else api.fail("GET /api/auth/registration");
  renderLogin(hash === "#/register" ? "register" : "login");
}
function leaveTo(hash) {
  globalThis.location.hash = hash;
  releaseCurrentScreen();
}

test("typing is kept between redraws, Show and the password help answer a click, and leaving forgets the password", () => {
  api.reset();
  state.auth.currentUser = null;
  globalThis.location.hash = "#/login";
  renderLogin("login");
  assert.ok(submitButton().hasAttribute("disabled"));
  input("auth-login", "felstell");
  input("auth-password", "secret");
  assert.equal(submitButton().hasAttribute("disabled"), false);
  assert.equal(view.querySelector("#auth-login").getAttribute("value"), "felstell", "the redraw writes what was typed back");

  fireEvent(view.querySelector("[data-toggle-password]"), "click");
  assert.equal(view.querySelector("#auth-password").getAttribute("type"), "text");
  assert.equal(view.querySelector("[data-toggle-password]").getAttribute("aria-pressed"), "true");
  fireEvent(view.querySelector('[aria-controls="auth-forgot"]'), "click");
  assert.equal(view.querySelector('[aria-controls="auth-forgot"]').getAttribute("aria-expanded"), "true");
  assert.equal(view.querySelector("#auth-forgot").hasAttribute("hidden"), false);

  // The switch is a link: the router draws the other mode, and what was typed goes with the coach.
  leaveTo("#/register");
  api.reply("GET /api/auth/registration", 200, { open: true });
  renderLogin("register");
  assert.equal(view.querySelector("#auth-login").getAttribute("value"), "felstell");
  assert.equal(view.querySelector("#auth-password").getAttribute("value"), "secret");
  assert.ok(view.querySelector(".g-meter--2"));

  leaveTo("#/ref");
  globalThis.location.hash = "#/login";
  renderLogin("login");
  assert.equal(view.querySelector("#auth-password").getAttribute("value"), "", "the password went when the coach left");
  assert.equal(view.querySelector("#auth-login").getAttribute("value"), "felstell");
  assert.equal(view.querySelector("#auth-password").getAttribute("type"), "password");
  assert.equal(view.querySelector('[aria-controls="auth-forgot"]').getAttribute("aria-expanded"), "false");
  leaveTo("#/ref");
  api.assertAnswered();
});

test("a registration that breaks a rule is told so on its fields and sends nothing", () => {
  signingIn("#/register");
  input("auth-login", "ab");
  assert.equal(view.querySelector(".g-field__error"), null, "nothing is said before the first try");
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  assert.deepEqual(api.calls.map(({ key }) => key), ["GET /api/auth/registration"], "the tab asked whether the site is open, and the form sent nothing");
  assert.equal(view.querySelector("#auth-login-error").textContent, "Username must be at least 3 characters.");
  assert.equal(document.activeElement, view.querySelector("#auth-login"), "the first field to fix has the focus");
  leaveTo("#/ref");
});

test("a refused sign-in is drawn on the screen, and typing takes it back", async () => {
  api.reset();
  state.auth.currentUser = null;
  globalThis.location.hash = "#/login";
  renderLogin("login");
  input("auth-login", "felstell");
  input("auth-password", "wrong");
  api.reply("POST /api/auth/login", 401, { error: { code: "WRONG_LOGIN_OR_PASSWORD", params: {}, message: "x" } });
  const submitted = fireEvent(view.querySelector("[data-auth-form]"), "submit");
  assert.equal(submitted.defaultPrevented, true, "the page does not post the form");
  await settle();
  assert.equal(view.querySelector('[role="alert"]').textContent, "Wrong username or password.");
  assert.equal(view.querySelector("#auth-password").getAttribute("aria-invalid"), "true");
  // M5: the coach is put in the first field the refusal is about, and both fields name the alert as their description.
  assert.equal(document.activeElement, view.querySelector("#auth-login"));
  assert.equal(view.querySelector('[role="alert"]').getAttribute("id"), "auth-alert");
  for (const id of ["#auth-login", "#auth-password"]) assert.equal(view.querySelector(id).getAttribute("aria-describedby"), "auth-alert", id);
  assert.equal(view.querySelector("[data-auth-form]").hasAttribute("aria-busy"), false);
  input("auth-password", "right");
  assert.equal(view.querySelector('[role="alert"]').textContent, "");
  assert.equal(view.querySelector("#auth-password").hasAttribute("aria-invalid"), false);
  leaveTo("#/ref");
  api.assertAnswered();
});

test("a sign-in the session refuses leaves the form as it was, says so, and stops waiting", async () => {
  signingIn();
  input("auth-login", "felstell");
  input("auth-password", "right");
  api.reply("POST /api/auth/login", 200, { token: "dead", user: { id: "u1", login: "felstell" } });
  api.reply("GET /api/auth/me", 200, { user: null });
  api.reply("GET /api/teams", 200, { teams: [] });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  assert.equal(view.querySelector("[data-auth-form]").getAttribute("aria-busy"), "true", "waiting while the answer is out");
  await settle();
  assert.equal(view.querySelector("[data-auth-form]").hasAttribute("aria-busy"), false);
  assert.equal(view.querySelector('[role="alert"]').textContent, NO_ANSWER);
  assert.equal(view.querySelector("#auth-login").getAttribute("value"), "felstell");
  assert.equal(view.querySelector("#auth-password").getAttribute("value"), "right");
  leaveTo("#/ref");
  api.assertAnswered();
});

// M7
test("a second press while the first is out sends nothing more", async () => {
  signingIn();
  input("auth-login", "felstell");
  input("auth-password", "wrong");
  api.reply("POST /api/auth/login", 401, { error: { code: "WRONG_LOGIN_OR_PASSWORD", params: {}, message: "x" } });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  assert.equal(posts("/api/auth/login"), 1);
  leaveTo("#/ref");
  api.assertAnswered();
});

test("signed in, the form is emptied and stops waiting", async () => {
  signingIn();
  input("auth-login", "felstell");
  input("auth-password", "right");
  fireEvent(view.querySelector("[data-toggle-password]"), "click");
  api.reply("POST /api/auth/login", 200, { token: "new", user: { id: "u1", login: "felstell" } });
  api.reply("GET /api/auth/me", 200, { user: { id: "u1", login: "felstell", preferences: {} } });
  api.reply("GET /api/teams", 200, { teams: [] });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  assert.equal(state.auth.currentUser?.login, "felstell");
  assert.deepEqual(["#auth-login", "#auth-password"].map((id) => view.querySelector(id).getAttribute("value")), ["", ""]);
  assert.equal(view.querySelector("#auth-password").getAttribute("type"), "password");
  assert.equal(view.querySelector("[data-auth-form]").hasAttribute("aria-busy"), false);
  assert.equal(view.querySelector('[role="alert"]').textContent, "");
  leaveTo("#/");
  state.auth.currentUser = null;
  api.assertAnswered();
});

// R13-M5: the form that was pressed is about to go; the keyboard starts at the screen the router brings, not at the page's top.
test("signed in or registered, the focus is on the screen that comes next, not dropped to the page", async () => {
  for (const [hash, path, user] of [["#/login", "/api/auth/login", { id: "u1", login: "felstell" }], ["#/register", "/api/auth/register", { id: "u2", login: "rookie" }]]) {
    signingIn(hash);
    input("auth-login", user.login);
    if (hash === "#/register") {
      input("auth-telegram", "rookie_one");
      input("auth-repeat", "secret1");
    }
    input("auth-password", "secret1");
    api.reply(`POST ${path}`, 200, { token: "new", user });
    api.reply("GET /api/auth/me", 200, { user: { ...user, preferences: {} } });
    api.reply("GET /api/teams", 200, { teams: [] });
    submitButton().focus();
    fireEvent(view.querySelector("[data-auth-form]"), "submit");
    await settle();
    assert.equal(state.auth.currentUser?.id, user.id, hash);
    assert.ok(document.activeElement === view, `${hash}: #app-view has the focus`);
    leaveTo("#/");
    state.auth.currentUser = null;
    api.assertAnswered();
  }
});

test("a refusal keeps the focus in the form, on the field it is about", async () => {
  signingIn();
  input("auth-login", "felstell");
  input("auth-password", "wrong");
  api.reply("POST /api/auth/login", 401, { error: { code: "WRONG_LOGIN_OR_PASSWORD", params: {}, message: "x" } });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  assert.ok(document.activeElement === view.querySelector("#auth-login"));
  leaveTo("#/ref");
  api.assertAnswered();
});

// M5: today the second press registered again and was told the login is taken.
test("an account made while the session could not be read is signed in to by the next press", async () => {
  signingIn("#/register");
  input("auth-login", "rookie");
  input("auth-telegram", "rookie_one");
  input("auth-password", "secret");
  input("auth-repeat", "secret");
  api.reply("POST /api/auth/register", 201, { token: "kept", user: { id: "u2", login: "rookie" } });
  api.fail("GET /api/auth/me");
  api.reply("GET /api/teams", 200, { teams: [] });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  assert.equal(view.querySelector('[role="alert"] .g-callout__sub').textContent, "You are signed in: reloading the page opens your account.");
  assert.equal(submitButton().textContent, "Sign in");
  api.reply("GET /api/auth/me", 200, { user: { id: "u2", login: "rookie", preferences: {} } });
  api.reply("POST /api/auth/login", 200, { token: "fresh", user: { id: "u2", login: "rookie" } });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  assert.deepEqual([posts("/api/auth/register"), posts("/api/auth/login")], [1, 1]);
  assert.deepEqual(api.calls.find((call) => call.key === "POST /api/auth/login").body, { login: "rookie", password: "secret" });
  assert.equal(state.auth.currentUser?.login, "rookie");
  leaveTo("#/");
  state.auth.currentUser = null;
});

test("another login typed after that is another account to register", async () => {
  signingIn("#/register");
  input("auth-login", "rookie");
  input("auth-telegram", "rookie_one");
  input("auth-password", "secret");
  input("auth-repeat", "secret");
  api.reply("POST /api/auth/register", 201, { token: "kept", user: { id: "u2", login: "rookie" } });
  api.fail("GET /api/auth/me");
  api.reply("GET /api/teams", 200, { teams: [] });
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  input("auth-login", "rookie2");
  assert.equal(submitButton().textContent, "Create account");
  leaveTo("#/ref");
});

// Final-wave item 4: a password shown as text is a text field, which a browser spell-checks (and may send to a
// spell service) and a phone capitalises and corrects, unless told not to: as the password sheet does (`verbatim`).
test("a password shown as text is taken as it is typed: no spell check, no capital, no correction", () => {
  const fields = (form) => {
    const fragment = mount(loginMarkup(form));
    return ["#auth-password", "#auth-repeat"].map((id) => fragment.querySelector(id)).filter(Boolean)
      .map((input) => ["spellcheck", "autocapitalize", "autocorrect"].map((name) => input.getAttribute(name)));
  };
  assert.deepEqual(fields({ ...empty, show: true }), [["false", "none", "off"]]);
  assert.deepEqual(fields({ ...empty, mode: "register", show: true }), [["false", "none", "off"], ["false", "none", "off"]]);
  assert.deepEqual(fields({ ...empty, mode: "register" }), [[null, null, null], [null, null, null]], "a password field hidden as dots is the browser's to leave alone");
});

// Final-wave item 5: the league's name is the dictionary's, like the frame's.
test("the league's name on the sign-in screen is the one the dictionary gives", async () => {
  const { setDictionaries } = await import("../src/core/i18n.mjs");
  const en = JSON.parse(read("src/i18n/en.json"));
  const ru = JSON.parse(read("src/i18n/ru.json"));
  setDictionaries({ en: { ...en, "shell.league": "Test League" }, ru });
  try {
    assert.equal(mount(loginMarkup(empty)).querySelector(".g-auth__name").textContent, "Test League");
  } finally {
    setDictionaries({ en, ru });
  }
});

// ---------------------------------------------------------------------------
// Registration an administrator closed (server/auth/registration.mjs)
// ---------------------------------------------------------------------------

const CLOSED = ["Registration is closed", "The league admin adds new coaches for now. Message them on Telegram and they will create your account."];
const closedWords = (root) => [root.querySelector("[data-auth-closed] .g-callout__title")?.textContent, root.querySelector("[data-auth-closed] .g-callout__sub")?.textContent];

test("a closed registration is said in place of its form, with whom to write to, and signing in is as it was", () => {
  const closed = mount(loginMarkup({ ...empty, mode: "register", closed: true }));
  assert.ok(!closed.querySelector("[data-auth-form]"), "no form for an account nobody will make");
  assert.ok(!closed.querySelector("input"), "nor a field");
  assert.equal(closed.querySelector("h1").textContent, "Coach registration");
  assert.deepEqual(closedWords(closed), CLOSED);
  assert.equal(closed.querySelector('[aria-current="page"]').getAttribute("href"), "#/register", "the tab the coach is on");
  assert.equal(closed.querySelector(".g-auth__switch a").getAttribute("href"), "#/login", "and the way to sign in under it");
  assert.ok(!closed.querySelector(".g-auth__note"), "what to do after registering is not said to someone who cannot");
  assertCspSafe(closed);
  assertStyled(closed, ...SHEETS);

  const signIn = mount(loginMarkup({ ...empty, closed: true }));
  assert.ok(signIn.querySelector("[data-auth-form] #auth-login") && signIn.querySelector("#auth-password"), "a coach with an account signs in");
  assert.ok(!signIn.querySelector("[data-auth-closed]"), "and is told nothing about registration");
  assert.ok(mount(loginMarkup({ ...empty, mode: "register", closed: false })).querySelector("[data-auth-form] #auth-telegram"), "open: the form");

  initLocale("ru");
  try {
    assert.deepEqual(closedWords(mount(loginMarkup({ ...empty, mode: "register", closed: true }))),
      ["Регистрация закрыта", "Новых тренеров сейчас добавляет администратор лиги. Напишите ему в Telegram, и он создаст вам аккаунт."]);
  } finally {
    initLocale("en");
  }
});

test("the register tab asks whether the site takes newcomers and draws the form until it is told no; the sign-in tab asks nothing", async () => {
  signingIn("#/login", { open: false });
  await settle();
  assert.deepEqual(api.calls, [], "signing in needs no answer about registration");
  assert.ok(view.querySelector("[data-auth-form] #auth-password"));
  leaveTo("#/ref");

  api.reset();
  globalThis.location.hash = "#/register";
  const asked = api.hold("GET /api/auth/registration");
  renderLogin("register");
  assert.ok(view.querySelector("[data-auth-form] #auth-telegram"), "the form, while the site has not said");
  input("auth-login", "rookie");
  view.querySelector("#auth-login").focus();
  asked.release({ status: 200, body: { open: false } });
  await settle();
  assert.ok(!view.querySelector("[data-auth-form]"), "told no, the form goes");
  assert.deepEqual(closedWords(view), CLOSED);
  assert.ok(document.activeElement === view.querySelector("[data-auth-closed]"), "the focus the field held is on the words that took its place");

  // Leaving and coming back: what the site said last is what is drawn, and it is asked again.
  leaveTo("#/ref");
  signingIn("#/register", { open: true });
  assert.deepEqual(closedWords(view), CLOSED, "closed, as last heard, until the answer comes");
  await settle();
  assert.ok(view.querySelector("[data-auth-form] #auth-telegram"), "open again: the form is back");
  assert.equal(view.querySelector("#auth-login").getAttribute("value"), "rookie", "with what was typed");
  leaveTo("#/ref");
  api.assertAnswered();
});

test("a site that does not say whether it is open leaves the form: the server refuses, not the page", async () => {
  for (const answer of [null, {}, { open: "no" }]) {
    signingIn("#/register", answer);
    await settle();
    assert.ok(view.querySelector("[data-auth-form] #auth-telegram"), JSON.stringify(answer));
    assert.ok(!view.querySelector("[data-auth-closed]"), JSON.stringify(answer));
    leaveTo("#/ref");
  }
});

test("a registration the site refuses as closed puts the words in place of the form", async () => {
  signingIn("#/register");
  await settle();
  input("auth-login", "rookie");
  input("auth-telegram", "rookie_one");
  input("auth-password", "secret");
  input("auth-repeat", "secret");
  api.reply("POST /api/auth/register", 403, { error: { code: "REGISTRATION_CLOSED", params: {}, message: "x" } });
  submitButton().focus();
  fireEvent(view.querySelector("[data-auth-form]"), "submit");
  await settle();
  assert.ok(!view.querySelector("[data-auth-form]"), "refused as closed, the form goes");
  assert.deepEqual(closedWords(view), CLOSED);
  assert.ok(document.activeElement === view.querySelector("[data-auth-closed]"), "the focus the button held is on the words");
  assert.equal(posts("/api/auth/register"), 1);
  // The way to sign in is still a tab away, and open again the form comes back.
  leaveTo("#/ref");
  signingIn("#/register", { open: true });
  await settle();
  assert.ok(view.querySelector("[data-auth-form]"));
  leaveTo("#/ref");
});
