import { escapeHtml as esc } from "../../core/dom.mjs";
import { formatDay, formatMoney as money } from "../../core/format.mjs";
import { t, getLocale } from "../../core/i18n.mjs";
import { adminTeamEditUrl, newTeamUrl, playerTeamUrl, teamsUrl, teamUrl } from "../../core/routes.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderCallout } from "../../ui/callout.mjs";
import { renderTextField } from "../../ui/text-field.mjs";
import { formatFields } from "./format.mjs";
import { redraftMarkup } from "./redraft.mjs";

const word = (k, values) => t(`wrap.${k}`, values);
const txt = (k, values) => esc(word(k, values));
const day = iso => formatDay(iso, {year:true});
const stamp = iso => new Date(iso).toLocaleString(getLocale(), {dateStyle:"medium",timeStyle:"short"});
const link = (key, href, kind) => renderButton({label:word(key),href,kind});
const button = (key, kind, disabled=false, data={}) => renderButton({label:word(key),kind,disabled,data:{wrap:key,...data}});
const row = (main, sub, action="") => `<div class="wrap-row"><div><strong>${esc(main)}</strong><small>${esc(sub)}</small></div>${action}</div>`;
const block = (key, body) => `<section class="wrap-block"><h2>${txt(key)}</h2>${body}</section>`;
const fold = (key, body) => `<details><summary>${txt(key)}</summary>${body}</details>`;
const field = (key, name=key) => renderTextField({id:"wrap-"+name,name,label:word(key),required:true});
const number = (key,value,max=100000,name=key,min=0) =>
  `<label>${txt(key)}<input name="${name}" type="number" inputmode="numeric" required min="${min}" max="${max}" value="${value}"></label>`;
const form = (key,fields,disabled=false) => `<form data-wrap-form="${key}">${fields}`
  + renderButton({label:word(key),type:"submit",disabled,kind:"primary"}) + "</form>";
const option = (value,label) => `<option value="${esc(value)}">${esc(label)}</option>`;
const select = (key,options) => `<label>${txt(key)}<select name="${key}" required>${options}</select></label>`;
export const closingRoster = (d, owner, team) => owner===d.userId ? teamUrl(team,"roster") : adminTeamEditUrl(owner,team);
const clubPath = (d,c) => ["grading","ready"].includes(c.phase) ? closingRoster(d,c.owner_id,c.team_id)
  : "#/seasons/"+c.season_id+"/club/"+c.team_id;
const archive = (sid,tid) => "#/seasons/"+sid+"/archive/team-"+tid;
const hint = (key,values) => `<p>${txt(key,values)}</p>`;

function walletPanel({wallet:w,drafts,target}) {
  if (!w) return "";
  const log=w.history.map(f=>row(f.team+" · "+f.season,day(f.created_at),money(f.amount))).join("");
  const topUp=target && drafts.length && w.available ? form("fund",select("teamId",drafts.map(r=>option(r.id,r.name)).join(""))
    +number("amount",w.available,w.available,"amount",1)) : "";
  return block("safe",row(money(w.balance),word("available",{sum:money(w.available),held:money(w.reserved)}))
    +hint("limit")+topUp+(log?fold("history",log):""));
}

export function dashboardMarkup(d) {
  const clubs=d.clubs?.map(c=>row(c.name,c.login+" · "+c.source,link(c.phase,clubPath(d,c),
    c.phase==="grading" || d.target && c.phase!=="ready"?"primary":"outline"))).join("");
  const seasons=d.seasons.map(s=>{
    const route="#/seasons/"+s.id;
    const phase=s.closed?"closed":s.opened?"grading":!s.round && s.id===d.target?.id?"registration":"active";
    const summary=word("summary",s)+(s.podium?" · "+s.podium.join(" / "):"");
    const action=s.closed?link("archive",route+"/archive"):s.opened||d.admin?link("manage",route):link("league","#/season");
    return row(s.name+" · "+word(phase),summary,action);
  }).join("");
  const create=d.admin && d.seasons[0]?.closed ? form("new-season",formatFields()):"";
  const registration=d.target?renderCallout({title:word("register",{season:d.target.name}),sub:word("registerHelp")})
    + `<div class="wrap-links">${link("league","#/season")}${d.userId?link("myTeams",teamsUrl())+link("newTeam",newTeamUrl()):""}</div>`:"";
  return registration+(clubs?block("clubs",hint("hold")+clubs):"")+block("list",(seasons||hint("empty"))+create)+walletPanel(d);
}

function preflight({checks,settings,teams}) {
  const pending=checks.pending.map(p=>row(p.home,p.away||"—")).join("");
  const fields=["gold","silver","bronze","played","win","draw"].map(k=>number(k,settings[k])).join("");
  const toggles=["trophy",...(checks.regularOnly?[]:["includeFinals"]),"includeTechnical"].map(k=>
    `<label><input name="${k}" type="checkbox"${settings[k]?" checked":""}> ${txt(k)}</label>`).join("");
  const status=checks.regularOnly ? t(checks.complete?"format.done":"format.pending") : word(checks.complete?"complete":"missing");
  const action=checks.regularOnly ? renderButton({label:t("adminSeason.rounds"),href:"#/administration/season"}) : link("finals","#/administration/finals");
  return block("checks",row(status,word("count",{n:teams.length}),action)
    +(checks.draft?hint("draft"):"")+pending)
    +block("prizes",hint("formula")+form("open",`<div class="wrap-grid">${fields}</div>${toggles}`,!checks.ready));
}

function honors(d) {
  const recipients=d.teams.map(c=>option(c.teamId,c.name)+c.players.map(p=>
    option(c.teamId+"/"+p.id,c.name+" · "+p.number+" "+p.name)).join("")).join("");
  return block("awards",d.awards.map((a,index)=>{
    const club=d.teams.find(c=>c.teamId===a.teamId);
    return row(a.title,[club?.name,club?.players.find(p=>p.id===a.playerId)?.name].filter(Boolean).join(" · "),
      d.admin?button("remove-award","danger-quiet",false,{index}):"");
  }).join("")+(d.admin?form("award",field("titleAward","title")+select("recipient",recipients)):""));
}

function logRows(d) {
  return d.history.map(item=>{
    const team=d.teams.find(c=>c.teamId===item.team_id);
    const label=item.action.startsWith("rd-")?word("drafting"):word(item.action);
    return row([team?.name,label,item.details.reason].filter(Boolean).join(" · "),stamp(item.created_at)+" · "+item.login);
  }).join("");
}

export function managementMarkup(d) {
  if (d.checks) return preflight(d);
  if (d.closedAt) return link("archive","#/seasons/"+d.id+"/archive","primary");
  const pending=d.teams.filter(c=>c.status==="grading").length;
  const rows=d.teams.map(c=>row(c.name+" · "+money(c.prize),c.login+" · "+word(c.status),
    !c.withdrawn&&(d.admin||c.userId===d.userId)?link("review",closingRoster(d,c.userId,c.teamId)):"")).join("");
  const admin=d.admin?block("finish",hint("closing")+button("close","primary",!!pending)
    +(d.teams.every(c=>c.revision===1)?button("cancel","danger-quiet"):"")+fold("history",logRows(d))):"";
  return block("grading",hint("remaining",{n:pending})+rows)+honors(d)+admin;
}

export function clubMarkup(d,c) {
  const history=link("before",archive(d.id,c.teamId)+"-before");
  if (c.status==="done") return block("done",history+link("live",playerTeamUrl(c.userId,c.teamId)));
  if (c.status==="retired"||c.withdrawn) return block(c.status,link("archive",archive(d.id,c.teamId)));
  const active=d.target && d.target.id===c.target && c.status==="drafting";
  const start=d.target?button(c.draft?"rd-resume":"rd-start","primary"):"";
  const intro=d.target?hint("register",{season:d.target.name}):hint("paused");
  return block(c.status,history+(active?intro:hint("hold")+intro+start))
    +(active?`<div data-redraft>${redraftMarkup(c)}</div>`:"")+fold("retire",hint("retireHelp")+button("retire","danger"));
}

export function careerMarkup(d) {
  return block("career",d.career.map(r=>{
    const stats=word("careerStats",{n:r.players.reduce((sum,p)=>sum+p.spp,0),m:r.medals.length});
    return row(r.season+" · "+r.team.name,stats,link("archive",archive(r.id,r.team.teamId)));
  }).join("")||hint("empty"));
}
