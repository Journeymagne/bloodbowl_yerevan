import { listenerGroup } from "../../core/dom.mjs";
import { t } from "../../core/i18n.mjs";
import { onScreenLeave } from "../../core/screen-lifecycle.mjs";
import { state } from "../../core/state.mjs";
import { view } from "../../core/view.mjs";
import { adminRequest } from "../../data/admin.mjs";
import { invalidateGames } from "../../data/games.mjs";
import { loadMyTeams } from "../../data/teams.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderCallout } from "../../ui/callout.mjs";
import { renderPageHead } from "../../ui/page-head.mjs";
import { confirmAction } from "../../ui/sheet.mjs";
import { readFormat, syncFormat } from "./format.mjs";
import { archiveMarkup } from "./archive.mjs";
import { wireRedraft } from "./redraft.mjs";
import { careerMarkup, closingRoster, clubMarkup, dashboardMarkup, managementMarkup } from "./pages.mjs";

function model(d) {
  if (!d?.club) return null;
  return {...d.club, race:state.data.teams.find(r=>r.slug===d.club.baseTeamSlug), skillGroups:state.data.skillGroups};
}

function markup(d,c) {
  if (!d) return "";
  if (d.career) return careerMarkup(d);
  if (d.seasons) return dashboardMarkup(d);
  if (c) return clubMarkup(d,c);
  return managementMarkup(d);
}

function draw(v) {
  if (!v.here) return;
  v.release?.();
  const d=v.data, c=model(d);
  const home=v.id?renderButton({href:"#/seasons",label:t("wrap.title")}):"";
  const refresh=renderButton({label:t("common.refresh"),data:{wrap:"refresh"}});
  const title=c?.name??d?.name??t("wrap.title");
  const sub=c?[c.login,d.name].join(" · "):"";
  const heading=renderPageHead({title,sub,phone:true,metaHtml:home+refresh});
  const alert=v.error?renderCallout({title:v.error,tone:"danger"}):"";
  const page=d?.snapshot?archiveMarkup(d,v.section):heading+`<div class="wrap-body">${alert}${markup(d,c)}</div>`;
  view.innerHTML=`<div data-screen="seasons">${page}</div>`;
  const draft=view.querySelector("[data-redraft]");
  v.release=draft?wireRedraft(draft,v.send):null;
  if (alert) view.querySelector(".wrap-body")?.scrollIntoView?.();
}

async function read(v) {
  const params=new URLSearchParams({id:v.id,mode:v.mode,team:["career","club"].includes(v.mode)?v.section:""});
  const result=await adminRequest("/api/seasons?"+params);
  if (!result.answer) throw Object.assign(new Error(result.refusal),{code:result.code});
  v.data=result.answer;
}

async function send(v,a) {
  if (!v.here||v.busy) return;
  v.busy=true;
  v.error="";
  view.setAttribute("aria-busy","true");
  try {
    const d=v.data, c=d?.club;
    if (["close","cancel","retire","fund","open","rd-register"].includes(a.type)) {
      const ok=await confirmAction({message:t(`wrap.ask.${a.type}`),destructive:["close","retire","cancel"].includes(a.type)});
      if (!ok || !v.here) return;
    }
    if (a.type!=="refresh") {
      const seasonId=d.id??d.target?.id??d.seasons[0].id;
      const body={...a,seasonId,teamId:c?.teamId??a.teamId,revision:c?.revision??d.revision,target:d.target?.id};
      const result=await adminRequest("/api/seasons",{method:"POST",body});
      if (!result.answer) {
        if (result.unknown||result.code==="SEASON_CHANGED") await read(v);
        throw Object.assign(new Error(result.refusal),{code:result.code});
      }
      state.season.loaded=false;
      invalidateGames();
      if (["open","cancel","close","fund","rd-register","retire"].includes(a.type)) await loadMyTeams(true);
      if (!v.here) return;
      if (a.type==="close") { location.hash="#/seasons"; return; }
    }
    const stage=c?.draft?.stage;
    await read(v);
    const club=v.data.club;
    if (v.here && club && ["grading","ready"].includes(club.status)) {
      location.replace(closingRoster(v.data,club.userId,club.teamId));
      return;
    }
    draw(v);
    if (v.here && (stage!==v.data.club?.draft?.stage||a.type==="open")) globalThis.scrollTo?.(0,0);
  } catch (error) {
    v.error=error.message;
    draw(v);
  } finally {
    v.busy=false;
    if (v.here) view.removeAttribute("aria-busy");
  }
}


function submission(form) {
  const type=form.dataset.wrapForm;
  if (type==="new-season") return {type,...readFormat(form)};
  const input=Object.fromEntries(new FormData(form));
  for (const el of form.elements) {
    if (el.type==="number") input[el.name]=el.valueAsNumber;
    if (el.type==="checkbox") input[el.name]=el.checked;
  }
  if (type==="open") return {type,settings:input};
  if (type==="award") {
    const [teamId,...parts]=input.recipient.split("/");
    return {type,title:input.title,teamId,playerId:parts.join("/")};
  }
  return {type,...input};
}

export async function renderSeasons(route) {
  const v={...route,here:true,send:(...args)=>send(v,...args)};
  const events=listenerGroup(view);
  onScreenLeave("seasons",()=>{v.here=false;v.release?.();events.release();view.removeAttribute("aria-busy");});
  events.on("click","[data-wrap]",(_,el)=>v.send({type:el.dataset.wrap,index:Number(el.dataset.index)}));
  events.on("change",'[name="playoffPlaces"]',(_,select)=>syncFormat(select.closest("form")));
  events.on("submit","[data-wrap-form]",(event,form)=>{event.preventDefault();v.send(submission(form));});
  draw(v);
  globalThis.scrollTo?.(0,0);
  await v.send({type:"refresh"});
}
