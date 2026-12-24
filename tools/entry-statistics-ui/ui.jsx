import React, {useId, useState} from "react";
import {flushSync} from "react-dom";
import {createRoot} from "react-dom/client";
import {Button, ComboBox, Input, Label, ListBox, Table} from "@heroui/react";
import {enableShadowDOM} from "react-stately/private/flags/flags";
import styles from "./compiled.css";

// 既存画面のCSSと分離しても、候補選択時の入力フォーカスを正しく追跡する。
enableShadowDOM();

const normalize = value => value.normalize("NFKC").toLocaleLowerCase("ja").replace(/\s+/g, "");
const compareName = new Intl.Collator("ja");
const amount = new Intl.NumberFormat("ja-JP");
const percentage = new Intl.NumberFormat("ja-JP", {
  style: "percent", signDisplay: "exceptZero", minimumFractionDigits: 1, maximumFractionDigits: 1,
});

// 大会・チームの共通検索欄。選んだ項目のIDを申込統計本体に返す。
function SearchPicker({label, placeholder, options, selectedKey, onSelect, disabled, portal}) {
  return (
    <ComboBox className="picker" fullWidth allowsEmptyCollection menuTrigger="input" defaultItems={options}
      value={selectedKey} onChange={onSelect} isDisabled={disabled}
      defaultFilter={(text, input) => normalize(text).includes(normalize(input))}>
      <Label className="field-label">{label}</Label>
      <ComboBox.InputGroup>
        <Input className="picker-input" placeholder={placeholder}/>
        <ComboBox.Trigger aria-label={label + "の候補を開く"}/>
      </ComboBox.InputGroup>
      <ComboBox.Popover className="picker-popover" UNSTABLE_portalContainer={portal}>
        <ListBox renderEmptyState={() => <div className="picker-empty">一致する候補がありません</div>}>
          {item => (
            <ListBox.Item id={item.id} textValue={item.name}>
              <Label>{item.name}</Label>
              <ListBox.ItemIndicator/>
            </ListBox.Item>
          )}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}

function Filters({series, seriesId, onSeries, years, yearId, onYear, groups, groupId, onGroup,
  groupLabel, groupDisabled, portal}) {
  const yearSelect = useId();
  return (
    <div className="filters">
      <SearchPicker label="大会名" placeholder="大会名を入力" options={series}
        selectedKey={seriesId || null} onSelect={id => { if (id !== null) onSeries(id); }}
        disabled={!series.length} portal={portal}/>
      <div className="year-field">
        <label className="field-label" htmlFor={yearSelect}>年度・開催回</label>
        <select id={yearSelect} value={yearId} disabled={!years.length} onChange={event => onYear(event.target.value)}>
          {years.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
      <SearchPicker label={groupLabel} placeholder="すべてのチーム" options={groups}
        selectedKey={groupId} onSelect={id => { if (id !== null) onGroup(id); }} disabled={groupDisabled} portal={portal}/>
    </div>
  );
}

function Measure({value, fallback, unit, note}) {
  if (value == null) return <span className="missing">{fallback}</span>;
  return <>{amount.format(value)}{unit ? <small>{unit}</small> : null}{note ? <span className="amount-note">{note}</span> : null}</>;
}

function Rate({entry}) {
  if (entry.rate === null) return <span className="missing" title={entry.reason}>{entry.rateLabel}</span>;
  const state = entry.rate > 0 ? "up" : entry.rate < 0 ? "down" : "flat";
  return <span className={state}>{percentage.format(entry.rate)}</span>;
}

const columns = [
  {id: "name", label: "申込団体"},
  {id: "current", label: "今年度"},
  {id: "previous", label: "前年度"},
  {id: "rate", label: "前年比"},
];

function compareRows(a, b, sort) {
  const left = a[sort.column];
  const right = b[sort.column];
  const byName = compareName.compare(a.name, b.name);
  if (left === null || right === null) return left === right ? byName : left === null ? 1 : -1;
  const order = sort.column === "name" ? byName : left - right;
  return (sort.direction === "descending" ? -order : order) || byName;
}

// チーム別の実績と前年比を比較する。集計APIから受け取った値を表示・並べ替えに使う。
function Comparison({groups, summary, selectedGroup, unit, years, onGroup, groupHeading, initialSort, onSort}) {
  const [sort, setSort] = useState(initialSort || {column: "current", direction: "descending"});
  function changeSort(next) {
    setSort(next);
    onSort(next);
  }
  const rows = groups.slice().sort((a, b) => compareRows(a, b, sort));
  return (
    <>
      <div className="scope">
        <div>
          <p className="scope-name">{summary.name}</p>
          <p className="scope-years">{years}</p>
        </div>
        {selectedGroup ? <Button variant="outline" className="reset" onPress={() => onGroup(null)}>全チームを表示</Button> : null}
      </div>
      <dl className="totals">
        <div><dt>今年度</dt><dd><Measure value={summary.current} fallback={summary.currentLabel} unit={unit} note={summary.currentNote}/></dd></div>
        <div><dt>前年度</dt><dd><Measure value={summary.previous} fallback={summary.previousLabel} unit={unit} note={summary.previousNote}/></dd></div>
        <div><dt>前年比</dt><dd><Rate entry={summary}/></dd></div>
      </dl>
      {summary.reason ? <p className="comparison-note">{summary.reason}</p> : null}
      <div className="table-note">{rows.length}団体 <span aria-hidden="true">/</span> 単位 {unit}</div>
      <Table variant="secondary" className="year-table">
        <Table.ScrollContainer>
          <Table.Content aria-label="チーム別前年比" sortDescriptor={sort} onSortChange={changeSort}>
            <Table.Header columns={columns}>
              {col => (
                <Table.Column id={col.id} isRowHeader={col.id === "name"} allowsSorting
                  className={col.id === "name" ? "name-col" : "value-col"}>
                  {({sortDirection}) => <Table.SortableColumnHeader sortDirection={sortDirection}>
                    {col.id === "name" ? groupHeading : col.label}
                  </Table.SortableColumnHeader>}
                </Table.Column>
              )}
            </Table.Header>
            <Table.Body items={rows} renderEmptyState={() => "申込団体はありません"}>
              {row => (
                <Table.Row id={row.id}>
                  <Table.Cell className="name-col">
                    {selectedGroup ? row.name : <Button variant="ghost" className="team-link" onPress={() => onGroup(row.id)}>{row.name}</Button>}
                  </Table.Cell>
                  <Table.Cell className="value-col"><strong><Measure value={row.current} fallback={row.currentLabel} note={row.currentNote}/></strong></Table.Cell>
                  <Table.Cell className="value-col"><Measure value={row.previous} fallback={row.previousLabel} note={row.previousNote}/></Table.Cell>
                  <Table.Cell className="value-col"><Rate entry={row}/></Table.Cell>
                </Table.Row>
              )}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
    </>
  );
}

// 既存の管理画面から検索と比較表だけを呼び出せるようにする。スタイルはこの部品内に閉じる。
function mount(host, Component, props) {
  const shadow = host.attachShadow({mode: "open"});
  const style = document.createElement("style");
  style.textContent = styles;
  const target = document.createElement("div");
  const portal = document.createElement("div");
  shadow.append(style, target, portal);
  const root = createRoot(target);
  // 旧コントロールは、新しい部品を描画できた時点で切り替える。
  let failure;
  try {
    flushSync(() => root.render(<Component {...props} portal={portal}/>));
    if (!target.firstElementChild) failure = new Error("統計の表示に失敗しました");
  } catch (error) {
    failure = error;
  }
  if (failure) {
    root.unmount();
    throw failure;
  }
  return () => root.unmount();
}

export const mountFilters = (host, props) => mount(host, Filters, props);
export const mountComparison = (host, props) => mount(host, Comparison, props);
