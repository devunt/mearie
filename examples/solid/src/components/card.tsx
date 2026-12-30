import { omit } from 'solid-js';
import type { JSX } from '@solidjs/web';

interface CardProps extends JSX.HTMLAttributes<HTMLDivElement> {}

export function Card(props: CardProps) {
  const others = omit(props, 'class', 'children');

  return (
    <div class={`border border-neutral-200 bg-white p-6 ${props.class || ''}`} {...others}>
      {props.children}
    </div>
  );
}
