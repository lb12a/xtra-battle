import { tx } from '../src/core/i18n.ts';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { FlaskConical, House, Settings as Gear, Swords, Users, Wrench } from 'lucide-preact';
import { api, connect, nf, pc, Toasts, toast, useLive, Page, Btn, go, Logo } from './lib.tsx';
import { Builder, Dashboard, Import, Locks, Optimize, TeamDetail, Teams } from './teams.tsx';
import { History, Labor, Monitor } from './labor.tsx';
import { Meta, Opponents, Plan, Portfolio, Scout } from './meta.tsx';
import { Tactics } from './tactics.tsx';
import { Calc, Formats, Replays, Settings, StatLab } from './tools.tsx';

/** Section, icon, and its pages. The first page opens with the section. */
const NAV: [string, any, [string, string][]][] = [
  [tx`Home`, House, [['dashboard', tx`Overview`]]],
  ['Teams', Users, [['teams', tx`My teams`], ['bauen', tx`Team builder`], ['import', 'Import'], ['sperren', tx`Locks`], ['taktik', tx`Tactics`], ['portfolio', tx`Compare teams`]]],
  [tx`Lab`, FlaskConical, [['labor', tx`Live`], ['optimieren', tx`New run`], ['experimente', tx`Past runs`], ['monitor', tx`Performance`]]],
  [tx`Opponents`, Swords, [['meta', 'Metagame'], ['gegner', tx`Opponent teams`], ['scout', 'Scout'], ['plan', tx`Matchup plans`]]],
  [tx`Tools`, Wrench, [['schaden', tx`Damage calculator`], ['punkte', tx`Stat points`], ['replay', 'Replays']]],
  [tx`Settings`, Gear, [['einstellungen', tx`General`], ['formate', tx`Formats`]]],
];
const read = () => location.hash.replace(/^#\/?/, '').split('/');

function App() {
  const [[view, arg], set] = useState(read()), [info, setInfo] = useState<any>(null), [theme, setT] = useState(document.documentElement.dataset.theme ?? 'dark'), L = useLive(), n = Number(arg) || undefined;
  const load = () => api('app.info').then((i) => { setInfo(i); setT(i.theme); }).catch((e) => toast(e.message, true));
  useEffect(() => { const f = () => { set(read()); document.querySelector('main')?.scrollTo(0, 0); }; addEventListener('hashchange', f); load(); return () => removeEventListener('hashchange', f); }, []);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const setTheme = (t: string) => { setT(t); void api('app.theme', { theme: t }); }, id = view || 'dashboard', key = `${id}/${arg ?? ''}/${info?.format ?? ''}`, run = L.lab?.state === 'running', here = id === 'team' ? 'teams' : id;
  const V: Record<string, () => any> = {
    dashboard: () => <Dashboard />, teams: () => <Teams />, team: () => <TeamDetail id={n!} />, bauen: () => <Builder id={n} />, import: () => <Import />, sperren: () => <Locks id={n} />, taktik: () => <Tactics id={n} />, optimieren: () => <Optimize id={n} />, labor: () => <Labor />, monitor: () => <Monitor />, experimente: () => <History id={n} />,
    meta: () => <Meta />, gegner: () => <Opponents />, scout: () => <Scout />, plan: () => <Plan k={arg} />, portfolio: () => <Portfolio />, schaden: () => <Calc />, punkte: () => <StatLab />, replay: () => <Replays id={n} />, formate: () => <Formats onUse={load} />, einstellungen: () => <Settings theme={theme} setTheme={setTheme} info={info} />,
  };
  const now = NAV.find((s) => s[2].some(([k]) => k === here));
  return <><nav class="rail" aria-label={tx`Sections`}><Logo />{NAV.map(([l, Icon, xs], i) => <a key={l} class={`sec ${i === NAV.length - 1 ? 'push' : ''}`} href={`#/${xs[0][0]}`} aria-current={xs === now?.[2] ? 'page' : undefined}><Icon size={22} strokeWidth={1.9} />{l}</a>)}</nav>
    <main><div class="sub">{(now?.[2].length ?? 0) > 1 && now![2].map(([k, l]) => <a key={k} href={`#/${k}`} aria-current={here === k ? 'page' : undefined}>{l}</a>)}
      <div class="stat">{!L.online ? <span class="lose">{tx`No connection to the program. Please restart it.`}</span> : <>{L.gov?.paused && <span class="lose">{tx`Paused: ${L.gov.paused}`}</span>}{run && L.lab.lab && <span><b>{nf(L.lab.lab.gamesPerSecond)}</b> {tx`battles per second`}</span>}{L.gov && <span>{tx`PC load`} <b>{pc(L.gov.cpu, 0)}</b></span>}<span>{info?.profile?.name.replace('[Gen 9 Champions] ', 'Champions ').replace('[Gen 9] ', '') ?? ''}</span></>}</div></div>
      <div key={key}>{(V[id] ?? (() => <Page title={tx`This page doesn't exist`}><Btn onClick={() => go('dashboard')}>{tx`Back to the overview`}</Btn></Page>))()}</div></main><Toasts /></>;
}
connect();
render(<App />, document.getElementById('app')!);
