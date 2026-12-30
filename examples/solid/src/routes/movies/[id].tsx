import { useParams } from '@solidjs/router';
import { createQuery, createMutation } from '@mearie/solid';
import { graphql } from '$mearie';
import { Card } from '../../components/card.tsx';
import { Star, Calendar, Users, MessageSquare, ThumbsUp, ThumbsDown } from '../../components/icons.tsx';
import { Errored, For, Loading, Show } from 'solid-js';

export default function MovieDetailPage() {
  const params = useParams();
  const movieId = () => params.id || '';

  const result = createQuery(
    graphql(`
      query MovieDetail($id: ID!) {
        movie(id: $id) {
          id
          title
          plot
          releaseDate
          runtime
          rating
          posterUrl
          backdropUrl
          likeCount
          dislikeCount

          credits {
            __typename

            ... on Cast {
              id
              character

              person {
                id
                name
                imageUrl
              }
            }

            ... on Crew {
              id
              job

              person {
                id
                name
                imageUrl
              }
            }
          }

          genres {
            id
            name
          }

          reviews {
            id
            rating
            text
            createdAt
          }
        }
      }
    `),
    () => ({
      id: movieId(),
    }),
  );

  const [likeMovie] = createMutation(
    graphql(`
      mutation LikeMovie($movieId: ID!) {
        likeMovie(movieId: $movieId) {
          id
          likeCount
          dislikeCount
        }
      }
    `),
  );

  const [dislikeMovie] = createMutation(
    graphql(`
      mutation DislikeMovie($movieId: ID!) {
        dislikeMovie(movieId: $movieId) {
          id
          likeCount
          dislikeCount
        }
      }
    `),
  );

  const handleLikeError = (error: unknown) => {
    console.error('Like mutation error:', error);
  };

  const handleDislikeError = (error: unknown) => {
    console.error('Dislike mutation error:', error);
  };

  const movie = () => result.data.movie;
  const cast = () => movie()?.credits.filter((c) => c.__typename === 'Cast') || [];
  const crew = () => movie()?.credits.filter((c) => c.__typename === 'Crew') || [];
  const directors = () => crew().filter((c) => c.__typename === 'Crew' && c.job === 'Director');

  return (
    <Errored
      fallback={(error) => (
        <Card class="bg-red-50 border-red-200">
          <div class="space-y-3">
            <h3 class="text-sm font-semibold text-neutral-950">Error</h3>
            <pre class="text-xs text-neutral-700 overflow-x-auto">{JSON.stringify(error(), null, 2)}</pre>
          </div>
        </Card>
      )}
    >
      <Loading fallback={<p class="text-sm text-neutral-500">Loading movie details...</p>}>
        <Show
          when={movie()}
          fallback={
            <Card class="text-center">
              <p class="text-sm text-neutral-500">Movie not found.</p>
            </Card>
          }
        >
          {(m) => (
            <div class="space-y-8">
              <h1 class="text-3xl font-bold text-neutral-950">{m().title}</h1>

              <div class="grid grid-cols-1 md:grid-cols-3 gap-8">
                <div class="md:col-span-1">
                  <Show when={m().posterUrl}>
                    <img src={m().posterUrl!} alt={m().title} class="w-full border border-neutral-200" />
                  </Show>
                </div>

                <div class="md:col-span-2 space-y-6">
                  <Card>
                    <div class="space-y-4">
                      <div class="flex items-center justify-between">
                        <div class="flex items-center flex-wrap gap-3">
                          <Show when={m().rating}>
                            <div class="flex items-center gap-2">
                              <Star class="w-5 h-5 fill-yellow-400 text-yellow-400" />
                              <span class="text-xl font-semibold text-neutral-950">{m().rating!.toFixed(1)}</span>
                            </div>
                          </Show>
                          <Show when={m().releaseDate}>
                            <div class="flex items-center gap-1.5 text-sm text-neutral-500">
                              <Calendar class="w-4 h-4" />
                              <span>
                                {m().releaseDate!.toLocaleDateString('en-US', {
                                  year: 'numeric',
                                  month: 'long',
                                  day: 'numeric',
                                  timeZone: 'UTC',
                                })}
                              </span>
                            </div>
                          </Show>
                          <div class="flex flex-wrap gap-2">
                            <For each={m().genres}>
                              {(genre) => (
                                <span class="inline-flex items-center px-2.5 py-0.5 text-xs font-medium bg-neutral-50 text-neutral-500 border border-neutral-200">
                                  {genre.name}
                                </span>
                              )}
                            </For>
                          </div>
                        </div>

                        <div class="flex items-center gap-0.5 border border-neutral-200 bg-white overflow-hidden">
                          <button
                            onClick={() => likeMovie({ movieId: movieId() }).catch(handleLikeError)}
                            class="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50 transition-colors cursor-pointer"
                            aria-label="Like movie"
                          >
                            <ThumbsUp class="w-4 h-4" />
                            <span>{m().likeCount}</span>
                          </button>
                          <div class="w-px h-6 bg-neutral-200" />
                          <button
                            onClick={() => dislikeMovie({ movieId: movieId() }).catch(handleDislikeError)}
                            class="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50 transition-colors cursor-pointer"
                            aria-label="Dislike movie"
                          >
                            <ThumbsDown class="w-4 h-4" />
                            <span>{m().dislikeCount}</span>
                          </button>
                        </div>
                      </div>

                      <Show when={m().plot}>
                        <div class="space-y-2">
                          <h3 class="text-sm font-semibold text-neutral-950">Plot</h3>
                          <p class="text-sm text-neutral-600">{m().plot}</p>
                        </div>
                      </Show>

                      <Show when={directors().length > 0}>
                        <div class="space-y-2">
                          <h3 class="text-sm font-semibold text-neutral-950">Director</h3>
                          <p class="text-sm text-neutral-600">
                            {directors()
                              .map((d) => (d.__typename === 'Crew' ? d.person.name : ''))
                              .join(', ')}
                          </p>
                        </div>
                      </Show>
                    </div>
                  </Card>

                  <Show when={cast().length > 0}>
                    <Card>
                      <div class="space-y-4">
                        <div class="flex items-center gap-2">
                          <Users class="w-4 h-4 text-neutral-950" />
                          <h3 class="text-sm font-semibold text-neutral-950">Cast</h3>
                        </div>
                        <div class="grid grid-cols-2 gap-3">
                          <For each={cast().slice(0, 12)}>
                            {(member) => (
                              <div class="flex gap-3 items-center">
                                <Show when={member.person.imageUrl}>
                                  <img
                                    src={member.person.imageUrl!}
                                    alt={member.person.name}
                                    class="w-12 h-12 rounded-full object-cover"
                                  />
                                </Show>
                                <div class="flex-1 min-w-0">
                                  <p class="text-sm font-medium text-neutral-950 truncate">{member.person.name}</p>
                                  <p class="text-xs text-neutral-500 truncate">{member.character}</p>
                                </div>
                              </div>
                            )}
                          </For>
                        </div>
                      </div>
                    </Card>
                  </Show>

                  <Show when={m().reviews && m().reviews!.length > 0}>
                    <Card>
                      <div class="space-y-4">
                        <div class="flex items-center gap-2">
                          <MessageSquare class="w-4 h-4 text-neutral-950" />
                          <h3 class="text-sm font-semibold text-neutral-950">Reviews ({m().reviews!.length})</h3>
                        </div>
                        <div class="space-y-3">
                          <For each={m().reviews!.slice(0, 5)}>
                            {(review) => (
                              <div class="border-l-2 border-neutral-200 pl-3">
                                <div class="flex items-center gap-2 mb-1">
                                  <div class="flex items-center gap-1">
                                    <Star class="w-3.5 h-3.5 fill-yellow-400 text-yellow-400" />
                                    <span class="text-sm font-medium text-neutral-950">{review.rating}</span>
                                  </div>
                                  <span class="text-xs text-neutral-400">
                                    {review.createdAt.toLocaleDateString('en-US', { timeZone: 'UTC' })}
                                  </span>
                                </div>
                                <Show when={review.text}>
                                  <p class="text-sm text-neutral-600 line-clamp-3">{review.text}</p>
                                </Show>
                              </div>
                            )}
                          </For>
                        </div>
                      </div>
                    </Card>
                  </Show>
                </div>
              </div>
            </div>
          )}
        </Show>
      </Loading>
    </Errored>
  );
}
