import { act, renderHook } from "@testing-library/react";
import { useSingleFlight } from "./use-single-flight";

describe("useSingleFlight", () => {
  it("starts the action once however many times it is triggered before it settles", () => {
    const { result } = renderHook(() => useSingleFlight());
    const start = vi.fn();

    act(() => {
      result.current.run(start);
      result.current.run(start);
      result.current.run(start);
    });

    expect(start).toHaveBeenCalledTimes(1);
  });

  it("allows the next action once the first one settled (release)", () => {
    const { result } = renderHook(() => useSingleFlight());
    const start = vi.fn();
    act(() => result.current.run(start));

    act(() => result.current.release());
    act(() => result.current.run(start));

    expect(start).toHaveBeenCalledTimes(2);
  });

  it("releases the guard when starting the action throws, so the control is never locked by an exception", () => {
    const { result } = renderHook(() => useSingleFlight());

    expect(() =>
      act(() =>
        result.current.run(() => {
          throw new Error("boom");
        }),
      ),
    ).toThrow("boom");

    const next = vi.fn();
    act(() => result.current.run(next));
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("keeps one stable guard across renders (a re-render never frees a running action)", () => {
    const { result, rerender } = renderHook(() => useSingleFlight());
    const first = result.current;
    const start = vi.fn();
    act(() => first.run(start));

    rerender();
    act(() => result.current.run(start));

    expect(result.current).toBe(first);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
