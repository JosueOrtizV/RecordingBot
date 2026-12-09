import React, { useEffect } from 'react';
import { NavLink } from 'react-router-dom';
import { LayoutDashboard, Video, Calendar, Disc, Settings, X, ShieldCheck, Monitor, UploadCloud } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useLocalRecorder } from '../context/LocalRecorderContext';

interface SidebarProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({ mobileOpen, onCloseMobile }) => {
  const { user } = useAuth();
  const { openModal } = useLocalRecorder();

  // Close on Escape key when mobile menu is open
  useEffect(() => {
    if (!mobileOpen || !onCloseMobile) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseMobile();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [mobileOpen, onCloseMobile]);

  const navItems = [
    { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { to: '/calendar', label: 'Calendario', icon: Calendar },
    { to: '/join', label: 'Unirse Directo', icon: Video, badge: 'On-Demand' },
    { to: '/recordings', label: 'Grabaciones', icon: Disc },
    { to: '/settings', label: 'Configuración', icon: Settings },
    ...(user?.role === 'admin'
      ? [{ to: '/admin/users', label: 'Usuarios', icon: ShieldCheck, badge: 'Admin' }]
      : []),
  ];

  const content = (
    <div className="flex flex-col justify-between min-h-full p-4">
      <div className="space-y-1">
        <div className="flex items-center justify-between px-3 mb-3">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
            Navegación
          </span>
          {mobileOpen && (
            <button
              onClick={onCloseMobile}
              className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 md:hidden"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              onClick={onCloseMobile}
              className={({ isActive }) =>
                `flex items-center justify-between px-3.5 py-2.5 rounded-2xl text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20 shadow-sm font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-900/60 border border-transparent'
                }`
              }
            >
              <div className="flex items-center gap-3">
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </div>
              {item.badge && (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 font-mono font-semibold">
                  {item.badge}
                </span>
              )}
            </NavLink>
          );
        })}

        <div className="pt-3 mt-3 border-t border-slate-200/70 dark:border-slate-800/70 space-y-1.5">
          <span className="px-3 text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 block">
            Respaldo Local
          </span>
          <button
            type="button"
            onClick={() => {
              onCloseMobile?.();
              openModal({ tab: 'record' });
            }}
            className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-sm font-semibold text-rose-600 dark:text-rose-400 bg-rose-500/10 hover:bg-rose-500/15 border border-rose-500/20 transition-all cursor-pointer"
          >
            <Monitor className="w-4 h-4 shrink-0" />
            <span>Grabar Pantalla</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onCloseMobile?.();
              openModal({ tab: 'upload' });
            }}
            className="w-full flex items-center gap-3 px-3.5 py-2 rounded-2xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-900/60 border border-slate-200/70 dark:border-slate-800 transition-all cursor-pointer"
          >
            <UploadCloud className="w-3.5 h-3.5 text-sky-500 shrink-0" />
            <span>Subir Video / Audio</span>
          </button>
        </div>
      </div>

      <div className="p-4 rounded-2xl bg-slate-100/80 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400 space-y-2 mt-4">
        <div className="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-semibold">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
          </span>
          <span className="text-[11px] uppercase tracking-wider font-bold">Worker Engine Activo</span>
        </div>
        <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
          Sincronización multi-cuenta con Google Drive y detección automática de reuniones.
        </p>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sticky sidebar */}
      <aside className="w-64 border-r border-slate-200/80 dark:border-slate-800/80 bg-white/80 dark:bg-slate-950/80 backdrop-blur-md hidden md:flex flex-col shrink-0 sticky top-14 sm:top-16 h-[calc(100vh-3.5rem)] sm:h-[calc(100vh-4rem)] overflow-y-auto transition-colors duration-200 z-10">
        {content}
      </aside>

      {/* Mobile drawer overlay */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/50 backdrop-blur-sm md:hidden animate-in fade-in"
          onClick={onCloseMobile}
        >
          <div
            className="w-72 max-w-[85vw] h-full bg-white dark:bg-slate-950 border-r border-slate-200 dark:border-slate-800 shadow-2xl animate-in slide-in-from-left duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            {content}
          </div>
        </div>
      )}
    </>
  );
};
