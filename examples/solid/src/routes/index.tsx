import { useLocation, useSearchParams } from '@solidjs/router';
import { createQuery, createSubscription, type AggregatedError, type DataOf } from '@mearie/solid';
import { graphql } from '$mearie';
import type { ReviewUpdates, Movies } from '$mearie';
import {
  createEffect,
  createMemo,
  createSignal,
  isPending,
  Errored,
  For,
  Loading,
  onCleanup,
  Show,
  snapshot,
} from 'solid-js';
import { MovieCard } from '../components/movie-card.tsx';
import { Card } from '../components/card.tsx';
import { Button } from '../components/button.tsx';
import { Search as SearchIcon, RefreshCw, ChevronDown, Radio, Star, Clock } from '../components/icons.tsx';

type MovieNode = DataOf<Movies>['movies']['edges'][number]['node'];

type ActivityItem = {
  id: string;
  timestamp: Date;
  message: string;
  data: DataOf<ReviewUpdates>['reviewAdded'];
};

const MovieGrid = (props: { movies: MovieNode[] }) => (
  <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
    <For each={props.movies}>{(movie) => <MovieCard $movie={movie} />}</For>
  </div>
);

export default function HomePage() {
  const location = useLocation();
  const [, setSearchParams] = useSearchParams();
  // The URL is the only place that holds the search query. Reading it from the object of `useSearchParams` works too, but
  // Solid warns (`RUN_WITH_ANCESTOR_OWNER`) if a memo is the first to read a parameter there, as `createQuery` does.
  const searchQuery = () => new URLSearchParams(location.search).get('q') ?? '';

  const [cursor, setCursor] = createSignal<string | undefined>(undefined);
  const [earlierMovies, setEarlierMovies] = createSignal<MovieNode[]>([]);
  const [isRetrying, setIsRetrying] = createSignal(false);
  const [activities, setActivities] = createSignal<ActivityItem[]>([]);
  const [reviewError, setReviewError] = createSignal<AggregatedError | undefined>(undefined);

  const moviesResult = createQuery(
    graphql(`
      query Movies($first: Int!, $after: String, $filter: MovieFilterInput) {
        movies(first: $first, after: $after, filter: $filter) {
          edges {
            cursor

            node {
              id
              ...MovieCard
            }
          }

          pageInfo {
            hasNextPage
            hasPreviousPage
            startCursor
            endCursor
          }

          totalCount
        }
      }
    `),
    () => ({
      first: 24,
      after: cursor(),
    }),
  );

  const searchResult = createQuery(
    graphql(`
      query Search($query: String!, $limit: Int) {
        search(query: $query, limit: $limit) {
          __typename

          ... on Movie {
            id
            title
            releaseDate
            posterUrl
          }

          ... on Person {
            id
            name
            imageUrl
          }
        }
      }
    `),
    () => ({ query: searchQuery(), limit: 20 }),
    () => ({ skip: !searchQuery() }),
  );

  const handleReviewData = (data: DataOf<ReviewUpdates>) => {
    const activity: ActivityItem = {
      id: `review-${data.reviewAdded.id}-${Date.now()}`,
      timestamp: data.reviewAdded.createdAt,
      message: `New review for "${data.reviewAdded.movie.title}"`,
      data: data.reviewAdded,
    };
    setActivities((prev) => [activity, ...prev].slice(0, 10));
    setReviewError(undefined);
  };

  const handleReviewError = (error: AggregatedError) => {
    console.error('Review subscription error:', error);
    setReviewError(error);
  };

  createSubscription(
    graphql(`
      subscription ReviewUpdates {
        reviewAdded {
          id
          rating
          text
          createdAt

          movie {
            id
            title
          }
        }
      }
    `),
    undefined,
    () => ({
      onData: handleReviewData,
      onError: handleReviewError,
    }),
  );

  const allMovies = createMemo(() => {
    const earlier = earlierMovies();
    const earlierIds = new Set(earlier.map((movie) => movie.id));
    // If the next page fails, nothing of this query can be read, not even the movies kept from it. A snapshot can.
    const current = moviesResult.data.movies.edges.map((edge) => snapshot(edge.node));
    return [...earlier, ...current.filter((movie) => !earlierIds.has(movie.id))];
  });

  const isLoadingMore = () => isPending(() => moviesResult.data);

  const handleLoadMore = () => {
    const { endCursor } = moviesResult.data.movies.pageInfo;
    if (endCursor) {
      // The screen stays as it is until the next page is there, and then shows both changes at once.
      setEarlierMovies(allMovies());
      setCursor(endCursor);
    }
  };

  const handleRetry = async (reset: () => void) => {
    setIsRetrying(true);
    try {
      // `reset` renders the list again, but only `refetch` requests it again.
      await moviesResult.refetch();
      reset();
    } catch {
      // The error stays on the screen.
    } finally {
      setIsRetrying(false);
    }
  };

  // Search once the user stops typing, not for every letter.
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const handleSearch = (value: string) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => setSearchParams({ q: value || undefined }), 300);
  };
  // Going back or forward drops what was typed, so it must not be searched for afterwards.
  createEffect(searchQuery, () => clearTimeout(searchTimer));
  onCleanup(() => clearTimeout(searchTimer));

  const formatTime = (date: Date) => {
    return new Date(date).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  };

  const groupedResults = createMemo(() => {
    const results = searchResult.data?.search ?? [];

    return {
      movies: results.filter((result) => result.__typename === 'Movie'),
      people: results.filter((result) => result.__typename === 'Person'),
    };
  });

  return (
    <div class="space-y-8">
      <div class="space-y-4">
        <h1 class="text-3xl font-bold text-neutral-950">Mearie Solid Examples</h1>
        <p class="text-sm text-neutral-600">Movies browser with search, pagination, and real-time updates</p>
      </div>

      <div class="border border-neutral-200 bg-white p-4">
        <div class="relative">
          <SearchIcon class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-neutral-400" />
          <input
            type="search"
            placeholder="Search for movies or people..."
            value={searchQuery()}
            onInput={(e) => handleSearch(e.currentTarget.value)}
            class="w-full pl-10 pr-4 py-2 border border-neutral-300 text-sm"
          />
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <div class="lg:col-span-2 space-y-8">
          <Show
            when={searchQuery()}
            fallback={
              <div class="space-y-8">
                <Errored
                  fallback={(error, reset) => (
                    <>
                      <Card class="bg-red-50 border-red-200">
                        <div class="space-y-3">
                          <h3 class="text-sm font-semibold text-neutral-950">Error</h3>
                          <pre class="text-xs text-neutral-700 overflow-x-auto">{JSON.stringify(error(), null, 2)}</pre>
                          <Button onClick={() => void handleRetry(reset)} disabled={isRetrying()}>
                            <RefreshCw class="w-3 h-3 mr-1.5" />
                            Retry
                          </Button>
                        </div>
                      </Card>

                      <Show when={earlierMovies().length > 0}>
                        <MovieGrid movies={earlierMovies()} />
                      </Show>
                    </>
                  )}
                >
                  <Loading fallback={<p class="text-sm text-neutral-500">Loading movies...</p>}>
                    <Show when={allMovies().length > 0}>
                      <div class="space-y-6">
                        <MovieGrid movies={allMovies()} />

                        <Show
                          when={moviesResult.data.movies.pageInfo.hasNextPage}
                          fallback={
                            <Card class="text-center">
                              <p class="text-sm text-neutral-500">No more movies to load</p>
                            </Card>
                          }
                        >
                          <div class="flex justify-center">
                            <Button onClick={handleLoadMore} disabled={isLoadingMore()}>
                              <ChevronDown class="w-4 h-4 mr-1.5" />
                              {isLoadingMore() ? 'Loading...' : 'Load More'}
                            </Button>
                          </div>
                        </Show>
                      </div>
                    </Show>
                  </Loading>
                </Errored>
              </div>
            }
          >
            <div class="space-y-8">
              <div class="space-y-4">
                <h2 class="text-2xl font-semibold text-neutral-950">Search Results</h2>
                <p class="text-sm text-neutral-600">Showing results for "{searchQuery()}"</p>
              </div>

              {/* `on` shows the fallback for every new query. `<Errored>` is inside, so that no error outlives its query. */}
              <Loading on={searchQuery()} fallback={<p class="text-sm text-neutral-500">Searching...</p>}>
                <Errored
                  fallback={(error) => (
                    <Card class="bg-red-50 border-red-200">
                      <h3 class="text-sm font-semibold text-neutral-950 mb-3">Error</h3>
                      <pre class="text-xs text-neutral-700 overflow-x-auto">{JSON.stringify(error(), null, 2)}</pre>
                    </Card>
                  )}
                >
                  <Show
                    when={searchResult.data?.search.length}
                    fallback={
                      <Card class="text-center">
                        <p class="text-sm text-neutral-500">No results found for "{searchQuery()}".</p>
                      </Card>
                    }
                  >
                    <div class="space-y-8">
                      <Show when={groupedResults().movies.length > 0}>
                        <div class="space-y-4">
                          <h2 class="text-xl font-semibold text-neutral-950">
                            Movies ({groupedResults().movies.length})
                          </h2>
                          <div class="space-y-2">
                            <For each={groupedResults().movies}>
                              {(movie) => (
                                <a href={`/movies/${movie.id}`} class="block border border-neutral-200 bg-white p-4">
                                  <div class="flex gap-4 items-center">
                                    <Show when={movie.posterUrl}>
                                      <img src={movie.posterUrl!} alt={movie.title} class="w-12 h-18 object-cover" />
                                    </Show>
                                    <div class="flex-1 min-w-0">
                                      <div class="text-sm font-medium text-neutral-950 truncate">{movie.title}</div>
                                      <div class="text-xs text-neutral-400">
                                        {movie.releaseDate?.getUTCFullYear() ?? ''}
                                      </div>
                                    </div>
                                  </div>
                                </a>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>

                      <Show when={groupedResults().people.length > 0}>
                        <div class="space-y-4">
                          <h2 class="text-xl font-semibold text-neutral-950">
                            People ({groupedResults().people.length})
                          </h2>
                          <div class="space-y-2">
                            <For each={groupedResults().people}>
                              {(person) => (
                                <div class="border border-neutral-200 bg-white p-4">
                                  <div class="flex gap-4 items-center">
                                    <Show when={person.imageUrl}>
                                      <img
                                        src={person.imageUrl!}
                                        alt={person.name}
                                        class="w-12 h-12 rounded-full object-cover"
                                      />
                                    </Show>
                                    <div class="flex-1 min-w-0">
                                      <div class="text-sm font-medium text-neutral-950 truncate">{person.name}</div>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </Errored>
              </Loading>
            </div>
          </Show>
        </div>

        <div class="lg:col-span-1">
          <div class="space-y-6 lg:sticky lg:top-8">
            <div class="border border-neutral-200 bg-white p-6 space-y-4">
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2.5">
                  <Radio class="w-5 h-5 text-neutral-950" />
                  <h2 class="text-lg font-semibold text-neutral-950">Live Updates</h2>
                </div>
                <div class="text-neutral-600 inline-flex items-center text-xs font-medium">
                  <div class={`w-1.5 h-1.5 rounded-full mr-1.5 ${!reviewError() ? 'bg-green-500' : 'bg-red-500'}`} />
                  {!reviewError() ? 'Connected' : 'Disconnected'}
                </div>
              </div>
              <p class="text-sm text-neutral-500">Real-time reviews via Server-Sent Events</p>
            </div>

            <Show when={reviewError()}>
              <div class="border border-red-200 bg-red-50 p-4">
                <div class="flex items-start gap-3">
                  <div class="w-5 h-5 rounded-full bg-red-100 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <span class="text-red-600 text-xs font-bold">!</span>
                  </div>
                  <div class="flex-1 space-y-2">
                    <h3 class="text-sm font-semibold text-red-900">Subscription Error</h3>
                    <pre class="text-xs text-red-700 overflow-x-auto">{JSON.stringify(reviewError(), null, 2)}</pre>
                  </div>
                </div>
              </div>
            </Show>

            <div class="border border-neutral-200 bg-white">
              <div class="p-4 border-b border-neutral-200">
                <div class="flex justify-between items-center">
                  <h3 class="text-sm font-semibold text-neutral-950">Activity Feed</h3>
                  <div class="text-neutral-600 inline-flex items-center text-xs font-medium">{activities().length}</div>
                </div>
              </div>

              <div class="p-4">
                <Show
                  when={activities().length > 0}
                  fallback={
                    <div class="text-center py-12">
                      <div class="w-12 h-12 rounded-full bg-neutral-100 flex items-center justify-center mx-auto mb-3">
                        <Star class="w-6 h-6 text-neutral-400" />
                      </div>
                      <p class="text-sm font-medium text-neutral-950 mb-1">No activity yet</p>
                      <p class="text-xs text-neutral-500">New reviews will appear here in real-time</p>
                    </div>
                  }
                >
                  <div class="space-y-2 max-h-[600px] overflow-y-auto">
                    <For each={activities()}>
                      {(activity) => (
                        <a
                          href={`/movies/${activity.data.movie.id}`}
                          class="block border border-neutral-200 bg-white p-3"
                        >
                          <div class="space-y-2">
                            <div class="flex items-start justify-between gap-3">
                              <p class="text-sm text-neutral-950 flex-1">{activity.data.movie.title}</p>
                              <div class="flex items-center gap-1 flex-shrink-0">
                                <Star class="w-3 h-3 text-neutral-950 fill-neutral-950" />
                                <span class="text-sm text-neutral-950">{activity.data.rating.toFixed(1)}</span>
                              </div>
                            </div>
                            <Show when={activity.data.text}>
                              <p class="text-xs text-neutral-600 line-clamp-2">{activity.data.text}</p>
                            </Show>
                            <div class="flex items-center gap-1">
                              <Clock class="w-3 h-3 text-neutral-400" />
                              <p class="text-xs text-neutral-500">{formatTime(activity.timestamp)}</p>
                            </div>
                          </div>
                        </a>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
