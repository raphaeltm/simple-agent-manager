import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from 'react';

/**
 * State that starts at a default and follows it while nobody has chosen anything else.
 *
 * A chat can open from a copy of its project saved on the device; the project itself then loads
 * and may name a different default.
 */
export function useStateFromDefault<T extends string>(
  defaultValue: T
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(defaultValue);
  const followed = useRef(defaultValue);
  useEffect(() => {
    const previous = followed.current;
    followed.current = defaultValue;
    setValue((current) => (current === previous ? defaultValue : current));
  }, [defaultValue]);
  return [value, setValue];
}
