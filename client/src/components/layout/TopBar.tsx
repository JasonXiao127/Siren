import { useState, FormEvent, useEffect } from 'react';
import { useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { Search, LogOut, User } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAuthStore } from '@/store/authStore';
import { logout as apiLogout } from '@/api/jellyfin';
import { withBase } from '@/lib/base';

export default function TopBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const logout = useAuthStore((state) => state.logout);
  const [searchTerm, setSearchTerm] = useState('');

  // Sync the search input with the URL query param when navigating
  useEffect(() => {
    setSearchTerm(searchParams.get('q') || '');
  }, [searchParams]);

  function handleSearch(e: FormEvent) {
    e.preventDefault();
    const term = searchTerm.trim();
    if (term) {
      navigate(`/search?q=${encodeURIComponent(term)}`);
    } else {
      // Empty submit clears stale results instead of leaving them up
      // under an empty box.
      navigate('/search');
    }
  }

  const [loggingOut, setLoggingOut] = useState(false);

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    // Local logout FIRST: its clearQueue fires the Jellyfin Stopped report
    // while the session cookie is still alive (reportClient carries it).
    // Deleting the server session first made that report 401 silently.
    logout();
    await apiLogout();
    // Preserve the current page across re-login (Login validates `next`) —
    // but only if still logged out: a fast re-login during the await must
    // not be bounced off its destination by this stale continuation.
    if (!useAuthStore.getState().user) {
      const next = encodeURIComponent(location.pathname + location.search);
      navigate(`/login?next=${next}`, { replace: true });
    }
  }

  return (
    <div className="flex h-full items-center justify-between px-4">
      {/* Logo */}
      <div className="flex items-center gap-2">
        <img src={withBase('/siren.svg')} alt="Siren" className="h-8 w-8" />
        <span className="text-lg font-bold">Siren</span>
      </div>

      {/* Search */}
      <form onSubmit={handleSearch} className="app-no-drag relative w-96">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          placeholder="Search songs, albums…"
          className="pl-9"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
        />
      </form>

      {/* User menu */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="app-no-drag gap-2">
            <User className="h-4 w-4" />
            <span>{user?.name || 'User'}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuLabel>{user?.name || 'User'}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={loggingOut} onClick={() => void handleLogout()}>
            <LogOut className="h-4 w-4" />
            {loggingOut ? 'Logging out…' : 'Logout'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}