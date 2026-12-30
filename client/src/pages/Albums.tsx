import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useAuthStore } from '@/store/authStore';
import { usePlayerStore } from '@/store/playerStore';
import { getAlbums, getAlbumTracks, buildImageUrl } from '@/api/jellyfin';
import { useMusicLibraryId } from '@/hooks/useMusicLibrary';
import { describeQueryError } from '@/lib/queryError';
import { beginPlayRequest, isLatestPlayRequest } from '@/lib/playRequest';
import { Artwork } from '@/components/common/Artwork';
import { LoadingSkeleton } from '@/components/common/LoadingSkeleton';
import { EmptyState } from '@/components/common/EmptyState';
import AddToPlaylistDialog from '@/components/player/AddToPlaylistDialog';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { Play, MoreHorizontal, ListPlus } from 'lucide-react';

export default function Albums() {
  const navigate = useNavigate();
  const userId = useAuthStore((state) => state.userId);
  const playQueue = usePlayerStore((state) => state.playQueue);
  const [addToPlaylistTrackIds, setAddToPlaylistTrackIds] = useState<string[] | null>(null);
  const [loadingAlbumId, setLoadingAlbumId] = useState<string | null>(null);
  // Last-click-wins via the shared play-request sequence (lib/playRequest).
  const { musicLibraryId, viewsReady } = useMusicLibraryId(userId);

  const {
    data: albums,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['albums', userId, musicLibraryId],
    queryFn: () => getAlbums(userId, musicLibraryId),
    enabled: !!userId && viewsReady,
  });

  async function handlePlayAlbum(albumId: string) {
    const requestId = beginPlayRequest();
    const requestUserId = userId;
    try {
      const tracks = await getAlbumTracks(userId, albumId);
      if (!isLatestPlayRequest(requestId)) return;
      if (useAuthStore.getState().userId !== requestUserId) return;
      if (tracks.length > 0) {
        playQueue(tracks, 0);
      }
    } catch (error) {
      console.error('Failed to load album tracks', error);
      if (isLatestPlayRequest(requestId)) {
        toast.error('Could not load album tracks');
      }
    }
  }

  async function handleAddAlbumToPlaylist(albumId: string) {
    if (!userId || loadingAlbumId) return;
    setLoadingAlbumId(albumId);
    try {
      const tracks = await getAlbumTracks(userId, albumId);
      if (tracks.length === 0) {
        toast.error('This album has no songs to add');
        return;
      }
      setAddToPlaylistTrackIds(tracks.map((t) => t.Id));
    } catch (error) {
      console.error('Failed to load album tracks', error);
      toast.error('Could not load album tracks');
    } finally {
      setLoadingAlbumId(null);
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Albums</h1>

      {isLoading || !viewsReady ? (
        <LoadingSkeleton />
      ) : isError ? (
        <EmptyState
          title="Couldn't load albums"
          description={describeQueryError(error)}
          action={
            <button
              onClick={() => void refetch()}
              className="rounded-full bg-secondary px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-secondary/70"
            >
              Retry
            </button>
          }
        />
      ) : !albums || albums.length === 0 ? (
        <EmptyState
          title="No albums found"
          description="Add music to your Jellyfin library to see albums here"
        />
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {albums.map((album) => {
            const imageUrl = buildImageUrl(album.Id, 300);
            return (
              <div
                key={album.Id}
                role="button"
                tabIndex={0}
                aria-label={`Open album ${album.Name}`}
                className="group space-y-2 rounded-md p-3 transition-colors hover:bg-secondary/50"
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || e.repeat) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    navigate(`/album/${album.Id}`);
                  }
                }}
              >
                <div
                  className="relative cursor-pointer"
                  onClick={() => navigate(`/album/${album.Id}`)}
                >
                  <Artwork
                    src={imageUrl}
                    alt={album.Name}
                    className="aspect-square w-full rounded-md"
                    iconClassName="h-10 w-10"
                    fill="blur"
                  />
                  <button
                    type="button"
                    aria-label={`Play ${album.Name}`}
                    className="absolute bottom-2 right-2 flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground opacity-0 shadow-lg transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handlePlayAlbum(album.Id);
                    }}
                  >
                    <Play className="h-5 w-5 fill-current" />
                  </button>
                </div>
                <div className="flex items-start justify-between gap-2">
                  <div
                    className="min-w-0 cursor-pointer"
                    onClick={() => navigate(`/album/${album.Id}`)}
                  >
                    <p className="truncate text-sm font-medium">{album.Name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {album.AlbumArtist || album.Artists?.[0] || 'Album'}
                    </p>
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                        onClick={(e) => e.stopPropagation()}
                        title="More options"
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        disabled={loadingAlbumId === album.Id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleAddAlbumToPlaylist(album.Id);
                        }}
                      >
                        <ListPlus className="h-4 w-4" />
                        {loadingAlbumId === album.Id ? 'Loading…' : 'Add album to playlist…'}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Add-album-to-playlist dialog */}
      <AddToPlaylistDialog
        open={!!addToPlaylistTrackIds}
        onOpenChange={(open) => {
          if (!open) setAddToPlaylistTrackIds(null);
        }}
        trackIds={addToPlaylistTrackIds || []}
      />
    </div>
  );
}