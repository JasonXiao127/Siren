import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuthStore } from '@/store/authStore';
import { usePlayerStore } from '@/store/playerStore';
import { getArtistAlbums, getItem, buildImageUrl, getAlbumTracks } from '@/api/jellyfin';
import { useMusicLibraryId } from '@/hooks/useMusicLibrary';
import { describeQueryError } from '@/lib/queryError';
import { beginPlayRequest, isLatestPlayRequest } from '@/lib/playRequest';
import { Artwork } from '@/components/common/Artwork';
import { LoadingSkeleton } from '@/components/common/LoadingSkeleton';
import { EmptyState } from '@/components/common/EmptyState';
import { Play } from 'lucide-react';

export default function ArtistView() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const userId = useAuthStore((state) => state.userId);
  const playQueue = usePlayerStore((state) => state.playQueue);
  // Last-click-wins via the shared play-request sequence (lib/playRequest).
  const { musicLibraryId, viewsReady } = useMusicLibraryId(userId);

  const { data: artist, isError: artistIsError } = useQuery({
    queryKey: ['artist', userId, id],
    queryFn: () => getItem(userId, id!),
    enabled: !!userId && !!id,
  });

  const { data: albums, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['artist-albums', userId, id, musicLibraryId],
    queryFn: () => getArtistAlbums(userId, id!, musicLibraryId),
    enabled: !!userId && !!id && viewsReady,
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

  const artistImageUrl = id ? buildImageUrl(id, 300) : null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-end gap-6">
        <Artwork
          src={artistImageUrl}
          alt="Artist"
          className="h-48 w-48 rounded-full shadow-lg"
          iconClassName="h-16 w-16"
        />
        <div className="flex-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Artist
          </p>
          <h1 className="text-4xl font-bold">{artist?.Name || 'Artist'}</h1>
          {artistIsError && (
            <p className="mt-1 text-sm text-destructive">Couldn't load artist details</p>
          )}
          <p className="mt-2 text-sm text-muted-foreground">
            {albums?.length || 0} albums
          </p>
        </div>
      </div>

      {/* Albums */}
      {isLoading || !viewsReady ? (
        <LoadingSkeleton />
      ) : isError ? (
        <EmptyState
          title="Couldn't load artist albums"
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
          description="This artist has no albums in your library"
        />
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {albums.map((album) => {
            const albumImageUrl = buildImageUrl(album.Id, 300);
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
                    src={albumImageUrl}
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
                <div className="cursor-pointer" onClick={() => navigate(`/album/${album.Id}`)}>
                  <p className="truncate text-sm font-medium">{album.Name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {String(album.ProductionYear ?? 'Album')}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}