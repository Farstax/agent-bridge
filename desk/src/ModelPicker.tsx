import { useMemo, useState } from "react";
import type { DeskCommandOption, Provider } from "./types";
import {
  buildModelPickerView,
  normalizeModelOptions,
  type ModelFilterPill,
  type NormalizedModelOption,
} from "./modelPicker";

interface ModelPickerProps {
  provider: Provider | undefined;
  options: readonly DeskCommandOption[];
  onSelect: (token: string) => void;
}

function ModelOptionRow({
  option,
  showGroup,
  onSelect,
}: {
  option: NormalizedModelOption;
  showGroup: boolean;
  onSelect: (token: string) => void;
}) {
  return (
    <button
      type="button"
      className="command-option model-picker-option"
      aria-pressed={option.selected}
      onClick={() => onSelect(option.token)}
    >
      <span className="model-picker-option-main">
        {option.selected ? "✓ " : ""}
        {option.displayName}
      </span>
      <span className="model-picker-option-meta">
        {showGroup && option.group && option.group !== "Models" && option.group !== "Routers" && (
          <span className="model-picker-vendor">{option.group}</span>
        )}
        {option.tier === "free" && <span className="command-option-tier model-picker-badge-free">Free</span>}
      </span>
    </button>
  );
}

export function ModelPicker({ provider, options, onSelect }: ModelPickerProps) {
  const [filter, setFilter] = useState<ModelFilterPill>("all");
  const [query, setQuery] = useState("");
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Map<string, boolean>>(() => new Map());

  const normalized = useMemo(() => normalizeModelOptions(provider, options), [provider, options]);
  const view = useMemo(() => buildModelPickerView(normalized, filter, query), [normalized, filter, query]);

  const toggleGroup = (name: string, currentlyOpen: boolean) => {
    setGroupOpenOverrides((previous) => {
      const next = new Map(previous);
      next.set(name, !currentlyOpen);
      return next;
    });
  };

  return (
    <div className="model-picker">
      <div className="model-picker-search-wrap">
        <label className="sr-only" htmlFor="desk-model-search">Search models or providers</label>
        <input
          id="desk-model-search"
          type="search"
          className="model-picker-search"
          value={query}
          placeholder="Search models or providers…"
          autoComplete="off"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.stopPropagation();
              setQuery("");
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="model-picker-search-clear"
            aria-label="Clear model search"
            onClick={() => setQuery("")}
          >
            ×
          </button>
        )}
      </div>

      {(view.freeCount > 0 || view.routerCount > 0) && (
        <div className="model-picker-pills" role="group" aria-label="Filter models">
          <button
            type="button"
            className="model-picker-pill"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            All
          </button>
          {view.freeCount > 0 && (
            <button
              type="button"
              className="model-picker-pill"
              aria-pressed={filter === "free"}
              onClick={() => setFilter("free")}
            >
              Free ({view.freeCount})
            </button>
          )}
          {view.routerCount > 0 && (
            <button
              type="button"
              className="model-picker-pill"
              aria-pressed={filter === "routers"}
              onClick={() => setFilter("routers")}
            >
              Routers ({view.routerCount})
            </button>
          )}
        </div>
      )}

      {provider === "opencode" && (
        <p className="model-picker-note">
          Paid models use your OpenRouter balance — check pricing on OpenRouter.
        </p>
      )}

      <div className="command-choice-list model-picker-list">
        {view.isFlatFiltered ? (
          view.flatOptions.length > 0 ? (
            view.flatOptions.map((option) => (
              <ModelOptionRow key={option.token} option={option} showGroup onSelect={onSelect} />
            ))
          ) : (
            <p className="model-picker-empty">No matching models</p>
          )
        ) : (
          <>
            {view.routers.length > 0 && (
              <div className="model-picker-section">
                <div className="model-picker-section-title">Routers</div>
                {view.routers.map((option) => (
                  <ModelOptionRow key={option.token} option={option} showGroup={false} onSelect={onSelect} />
                ))}
              </div>
            )}

            {view.free.length > 0 && (
              <div className="model-picker-section">
                <div className="model-picker-section-title">Free</div>
                {view.free.map((option) => (
                  <ModelOptionRow key={option.token} option={option} showGroup onSelect={onSelect} />
                ))}
              </div>
            )}

            {view.providerGroups.length > 0 && (
              <div className="model-picker-section">
                <div className="model-picker-section-title">Providers</div>
                {view.providerGroups.map((group) => {
                  const open = groupOpenOverrides.get(group.name) ?? group.hasSelected;
                  return (
                    <div key={group.name} className="model-group">
                      <button
                        type="button"
                        className="model-group-toggle"
                        aria-expanded={open}
                        onClick={() => toggleGroup(group.name, open)}
                      >
                        <span className="model-group-name">
                          <span className="model-group-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                          {group.name}
                        </span>
                        <span className="model-group-count">{group.options.length}</span>
                      </button>
                      {open && (
                        <div className="model-group-items">
                          {group.options.map((option) => (
                            <ModelOptionRow key={option.token} option={option} showGroup={false} onSelect={onSelect} />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
