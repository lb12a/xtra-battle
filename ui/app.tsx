import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, connect, nf, pc, Toasts, toast, useLive, Page, Btn, go } from './lib.tsx';
import { Builder, Dashboard, Import, Locks, Optimize, TeamDetail, Teams } from './teams.tsx';
import { History, Labor, Monitor } from './labor.tsx';
import { Meta, Opponents, Plan, Portfolio, Scout } from './meta.tsx';
import { Calc, Formats, Replays, Settings, StatLab } from './tools.tsx';

const NAV: [string, [string, string][]][] = [
  ['Überblick', [['dashboard', 'Dashboard']]],
  ['Teams', [['teams', 'Meine Teams'], ['bauen', 'Team-Builder'], ['import', 'Import'], ['sperren', 'Sperren']]],
  ['Labor', [['optimieren', 'Team optimieren'], ['labor', 'Autonomes Labor'], ['monitor', 'Simulationsmonitor'], ['experimente', 'Experimente']]],
  ['Gegner', [['meta', 'Metagame'], ['gegner', 'Gegnerdatenbank'], ['scout', 'Gegner-Scout'], ['plan', 'Matchup-Pläne'], ['portfolio', 'Team-Portfolio']]],
  ['Werkzeuge', [['schaden', 'Schadensrechner'], ['punkte', 'Statpunkte-Labor'], ['replay', 'Replay-Analyse']]],
  ['System', [['formate', 'Formate'], ['einstellungen', 'Einstellungen']]],
];
const read = () => location.hash.replace(/^#\/?/, '').split('/');

function App() {
  const [[view, arg], set] = useState(read()), [info, setInfo] = useState<any>(null), [theme, setT] = useState('dark'), L = useLive(), n = Number(arg) || undefined;
  const load = () => api('app.info').then((i) => { setInfo(i); setT(i.theme); }).catch((e) => toast(e.message, true));
  useEffect(() => { const f = () => { set(read()); document.querySelector('main')?.scrollTo(0, 0); }; addEventListener('hashchange', f); load(); return () => removeEventListener('hashchange', f); }, []);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const setTheme = (t: string) => { setT(t); void api('app.theme', { theme: t }); }, id = view || 'dashboard', key = `${id}/${arg ?? ''}/${info?.format ?? ''}`, run = L.lab?.state === 'running';
  const V: Record<string, () => any> = {
    dashboard: () => <Dashboard />, teams: () => <Teams />, team: () => <TeamDetail id={n!} />, bauen: () => <Builder id={n} />, import: () => <Import />, sperren: () => <Locks id={n} />, optimieren: () => <Optimize id={n} />, labor: () => <Labor />, monitor: () => <Monitor />, experimente: () => <History id={n} />,
    meta: () => <Meta />, gegner: () => <Opponents />, scout: () => <Scout />, plan: () => <Plan k={arg} />, portfolio: () => <Portfolio />, schaden: () => <Calc />, punkte: () => <StatLab />, replay: () => <Replays id={n} />, formate: () => <Formats onUse={load} />, einstellungen: () => <Settings theme={theme} setTheme={setTheme} />,
  };
  return <><nav aria-label="Bereiche"><div class="brand"><img src="icon.svg" alt="" /><span>XtraBattle</span></div>{NAV.map(([g, xs]) => <section key={g}><span>{g}</span>{xs.map(([k, l]) => <a key={k} href={`#/${k}`} aria-current={id === k || (id === 'team' && k === 'teams') ? 'page' : undefined}>{l}{k === 'labor' && run && <i class="live" title="Läuft" />}</a>)}</section>)}</nav>
    <main><div class="bar"><span>Format <b>{info?.profile?.name.replace('[Gen 9 Champions] ', 'Pokémon Champions, ').replace('[Gen 9] ', '') ?? '…'}</b></span>{L.gov && <span>PC-Auslastung <b class="num">{pc(L.gov.cpu, 0)}</b></span>}{run && L.lab.lab && <span>Labor <b class="num">{nf(L.lab.lab.gamesPerSecond)}</b> Partien pro Sekunde</span>}{L.gov?.paused && <span class="lose">Pausiert: {L.gov.paused}</span>}{!L.online && <span class="lose push">Keine Verbindung zum Programm. Starte es neu.</span>}</div>
      <div key={key}>{(V[id] ?? (() => <Page title="Diese Seite gibt es nicht"><Btn onClick={() => go('dashboard')}>Zum Dashboard</Btn></Page>))()}</div></main><Toasts /></>;
}
connect();
render(<App />, document.getElementById('app')!);
