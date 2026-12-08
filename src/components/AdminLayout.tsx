import React, { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useOfflineSync } from '../hooks/useOfflineSync';

export const AdminLayout: React.FC = () => {
  const { profile, signOut } = useAuth();
  const { darkMode, toggleDarkMode } = useDarkMode();
  const { isOnline, pendingLogs } = useOfflineSync();
  const navigate = useNavigate();
  const location = useLocation();
  const [currentDate, setCurrentDate] = useState(() => new Date());

  const navItemClass = ({ isActive }: { isActive: boolean }) =>
    `nav-item ${isActive ? 'nav-item--active' : ''}`;

  useEffect(() => {
    const timer = window.setInterval(() => setCurrentDate(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const currentTime = currentDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const currentDay = currentDate.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });

  const handleSignOut = async () => {
    await signOut();
    navigate('/login');
  };

  return (
    <div className="flex min-h-screen bg-transparent">
      {/* Sidebar */}
      <aside className="w-64 glass-panel border-r border-white/20 flex flex-col hidden md:flex fixed h-[calc(100vh-2rem)] z-10 top-4 left-4 rounded-[2rem] overflow-hidden print:hidden shadow-[0_18px_48px_rgba(15,76,129,0.12)]">
        <div className="p-6 pb-4">
          <div className="flex items-center gap-4 mb-5">
            <div className="w-12 h-12 bg-gradient-to-br from-primary to-primary-strong rounded-2xl shadow-xl flex items-center justify-center border border-white/50 relative overflow-hidden group">
              <span className="material-symbols-outlined text-white text-2xl">school</span>
            </div>
            <div>
              <h1 className="font-headline font-extrabold text-2xl text-primary tracking-tighter leading-none">CETI</h1>
              <p className="text-[10px] text-outline font-bold uppercase tracking-widest mt-1 opacity-80">Nova Itarana</p>
            </div>
          </div>
          <div className="flex flex-col gap-1.5 mt-3">
            <div className="px-2 py-1 bg-primary/5 rounded-full inline-block border border-primary/10 w-fit">
              <p className="text-[8px] text-primary font-black uppercase tracking-[0.2em] px-2">{profile?.role}</p>
            </div>
            {!isOnline && (
              <div className="flex items-center gap-1 text-[8px] font-black text-orange-600 bg-orange-100 rounded-full px-2 py-0.5 border border-orange-200 uppercase w-fit tracking-wider animate-pulse">
                <span className="material-symbols-outlined text-[10px]">wifi_off</span>
                Offline ({pendingLogs.length})
              </div>
            )}
          </div>
          <div className="mt-5 rounded-2xl border border-primary/10 bg-gradient-to-r from-primary/5 via-white/80 to-sky-100/80 px-4 py-3 shadow-sm">
            <div className="flex items-center gap-2 text-primary">
              <span className="material-symbols-outlined text-lg">schedule</span>
              <span className="font-mono text-xl font-black tracking-tight tabular-nums">{currentTime}</span>
            </div>
            <p className="mt-1 text-[9px] font-bold capitalize tracking-wide text-outline">{currentDay}</p>
          </div>
        </div>

        <nav className="flex-1 px-3 py-3 space-y-1.5 overflow-y-auto">
          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR') && (
            <>
              <NavLink to="/dashboard" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">space_dashboard</span>
                Dashboard
              </NavLink>

              <NavLink to="/students" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">badge</span>
                Alunos
              </NavLink>

              <NavLink to="/student-history" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">manage_search</span>
                Histórico do aluno
              </NavLink>

              <NavLink to="/student-dossier" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">folder_shared</span>
                Prontuário digital
              </NavLink>

              <NavLink to="/school-calendar" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">calendar_month</span>
                Calendário escolar
              </NavLink>

              <NavLink to="/data-quality" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">fact_check</span>
                Revisão de cadastros
              </NavLink>

              <NavLink to="/school-documents" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">description</span>
                Modelos de documentos
              </NavLink>

              <NavLink to="/sigeduc-boletins" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">picture_as_pdf</span>
                Boletins SIGEduc
              </NavLink>

              <NavLink to="/workflow" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">account_tree</span>
                Processos
              </NavLink>

              <NavLink to="/audit" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">history</span>
                Auditoria
              </NavLink>

              <NavLink
                to="/absences"
                className={({ isActive }) => navItemClass({
                  isActive: isActive && new URLSearchParams(location.search).get('aba') !== 'frequencia',
                })}
              >
                <span className="material-symbols-outlined text-lg">event_busy</span>
                Faltas e Abonos
              </NavLink>

              <NavLink
                to="/absences?aba=frequencia"
                className={({ isActive }) => navItemClass({
                  isActive: isActive && new URLSearchParams(location.search).get('aba') === 'frequencia',
                })}
              >
                <span className="material-symbols-outlined text-lg">bar_chart</span>
                Frequência por turma
              </NavLink>

              <NavLink to="/admin/users" className={({ isActive }) => navItemClass({ isActive })}>
                <span className="material-symbols-outlined text-lg">admin_panel_settings</span>
                Usuários
              </NavLink>
            </>
          )}

          <NavLink to="/occurrences" className={({ isActive }) => navItemClass({ isActive })}>
            <span className="material-symbols-outlined text-lg">report</span>
            Ocorrências
          </NavLink>

          {/* Ocultado a pedido do usuário
          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR' || profile?.role === 'PORTEIRO') && (
            <>
              <NavLink to="/scanner" ... />
              ...
            </>
          )}
          */}

          <NavLink to="/id" className={({ isActive }) => navItemClass({ isActive })}>
            <span className="material-symbols-outlined text-lg">id_card</span>
            Meu Cartão
          </NavLink>
        </nav>

        <div className="p-4 border-t border-white/20 space-y-2">
          <button 
            onClick={toggleDarkMode}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary/5 hover:bg-primary/10 text-primary transition-all font-bold text-xs"
          >
            <span className="material-symbols-outlined text-base">{darkMode ? 'light_mode' : 'dark_mode'}</span>
            {darkMode ? 'Tema Claro' : 'Tema Escuro'}
          </button>
          
          <button 
            onClick={handleSignOut}
            className="w-full flex items-center justify-center gap-2 px-4 py-3.5 rounded-xl bg-error-container/50 text-on-error-container font-bold hover:bg-error-container transition-all"
          >
            <span className="material-symbols-outlined text-lg">logout</span>
            Sair
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="flex-1 md:ml-[18rem] w-full md:mt-4 md:mr-4 md:mb-4 print:ml-0 print:m-0 print:p-0">
        {/* Mobile Header */}
        <div className="md:hidden glass-panel mx-4 mt-4 mb-4 rounded-2xl px-6 py-4 flex items-center justify-between sticky top-4 z-40 print:hidden">
           <div className="flex items-center gap-3">
             <div className="w-8 h-8 bg-primary rounded-lg flex items-center justify-center">
               <span className="material-symbols-outlined text-white text-sm">school</span>
             </div>
             <h1 className="font-headline font-extrabold text-lg text-primary tracking-tight">CETI</h1>
           </div>
            <div className="flex items-center gap-2.5">
             <div className="hidden text-right sm:block">
               <p className="font-mono text-sm font-black leading-none tabular-nums text-primary">{currentTime}</p>
               <p className="mt-1 text-[8px] font-bold capitalize leading-none text-outline">{currentDay}</p>
             </div>
             <div className="text-right">
               <p className="text-[8px] font-black uppercase text-primary tracking-widest leading-none">{profile?.role}</p>
               <p className="text-[10px] font-bold text-outline leading-tight">{profile?.full_name?.split(' ')[0]}</p>
             </div>
             {!isOnline && (
               <div className="w-8 h-8 flex items-center justify-center bg-orange-100 text-orange-600 rounded-lg animate-pulse" title={`Offline (${pendingLogs.length} salvos)`}>
                 <span className="material-symbols-outlined text-base">wifi_off</span>
               </div>
             )}
             <button onClick={toggleDarkMode} className="w-8 h-8 flex items-center justify-center bg-primary/10 text-primary rounded-lg">
               <span className="material-symbols-outlined text-base">{darkMode ? 'light_mode' : 'dark_mode'}</span>
             </button>
             <button onClick={handleSignOut} className="w-8 h-8 flex items-center justify-center bg-logo-red/10 text-logo-red rounded-lg">
               <span className="material-symbols-outlined text-base">logout</span>
             </button>
            </div>
        </div>
        
        <div className="animate-in fade-in slide-in-from-bottom-2 duration-700 w-full h-full pb-24 md:pb-0 print:p-0 print:m-0 print:animate-none">
          <Outlet />
        </div>

        {/* Mobile Bottom Navigation */}
        <nav className="md:hidden fixed bottom-6 left-4 right-4 h-20 glass-panel rounded-[2rem] border border-white/40 shadow-2xl z-50 flex items-center justify-around px-2 print:hidden">
          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR') && (
            <NavLink to="/dashboard" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
              <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>space_dashboard</span>
              <span className="text-[8px] font-black uppercase tracking-tighter">Início</span>
            </NavLink>
          )}

          <NavLink to="/occurrences" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
            <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>report</span>
            <span className="text-[8px] font-black uppercase tracking-tighter">Ocorrências</span>
          </NavLink>

          {/* Ocultado
          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR' || profile?.role === 'PORTEIRO') && (
            <NavLink to="/scanner" ... />
          )}
          */}

          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR') && (
            <NavLink to="/students" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
              <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>groups</span>
              <span className="text-[8px] font-black uppercase tracking-tighter">Alunos</span>
            </NavLink>
          )}

          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR') && (
            <NavLink to="/student-history" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
              <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>manage_search</span>
              <span className="text-[8px] font-black uppercase tracking-tighter">Histórico</span>
            </NavLink>
          )}

          {(profile?.role === 'ADM' || profile?.role === 'DIRETOR') && (
            <NavLink to="/workflow" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
              <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>account_tree</span>
              <span className="text-[8px] font-black uppercase tracking-tighter">Processos</span>
            </NavLink>
          )}

          {/* Ocultado
          <NavLink to="/daily-access-report" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
            <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>description</span>
            <span className="text-[8px] font-black uppercase tracking-tighter">Relatos</span>
          </NavLink>
          */}

          <NavLink to="/id" className={({isActive}) => `flex flex-col items-center gap-1 p-2 rounded-2xl transition-all ${isActive ? 'text-primary scale-110' : 'text-outline hover:text-primary/70'}`}>
            <span className="material-symbols-outlined text-2xl" style={{fontVariationSettings: "'FILL' 1"}}>account_circle</span>
            <span className="text-[8px] font-black uppercase tracking-tighter">Perfil</span>
          </NavLink>
        </nav>
      </main>
    </div>
  );
};
