'use strict';

/**
 * Stateway-specific configuration checks. Each one mirrors a publish-time rule of the engine
 * (https://docs.stateway.io: Supported Elements & Fields, Service Tasks, Decision Models,
 * Variable Expressions, Timers, Multi-Instance), so a file that passes here is not refused by
 * `POST /v1/definitions` for these reasons.
 *
 * Extension placement (which `stateway:` element or attribute goes on which BPMN element) is read
 * from the `associations` block of ../moddle/stateway.json — a copy of the engine's own descriptor
 * (src/engine/parser/stateway-moddle.json in Stateway) plus one `DecisionAttributes` type that lets
 * bpmn-moddle know `stateway:decisionRef` / `decisionVersion` on a businessRuleTask. Placement is
 * not restated here.
 */

const descriptor = require('../moddle/stateway.json');

// Same grammar as the engine's timer parser (cron: shape only — the engine also checks each field).
const DURATION = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
// Header timeouts have a fixed length: no years, months or weeks.
const TIMEOUT = /^P(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;
// A task's due date needs the time and the time zone.
const DUE_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
// With a business calendar: whole days, or hours, minutes and seconds.
const BUSINESS_DURATION = /^P(?:\d+D|T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)$/;
const CYCLE = /^R(\d*)\/([^/]+)(?:\/([^/]+))?$/;
const CRON = /^(?:CRON_TZ=(\S+)\s+)?((?:[\dA-Za-z*?,\-/#]+\s+){4}[\dA-Za-z*?,\-/#]+)$/;

const VARIABLE_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_LOOP_NAMES = [ 'loopCounter', 'nrOfInstances', 'nrOfActiveInstances', 'nrOfCompletedInstances', 'countOf' ];

const LEGACY_TYPES = [ 'InputOutput', 'InputParameter', 'OutputParameter' ];

// Supported task headers per element type (the engine rejects any other key).
const HEADERS = {
  'bpmn:ServiceTask': [ 'url', 'headers', 'authorization', 'method', 'timeout', 'executionMode', 'callbackEvent', 'callbackTimeout', 'callbackCorrelation', 'retryCount', 'retryBackoff' ],
  'bpmn:SendTask': [ 'url', 'headers', 'authorization', 'method', 'timeout', 'callbackEvent', 'retryCount', 'retryBackoff', 'responseEvent' ],
  'bpmn:BusinessRuleTask': [ 'decisionKey', 'decisionVersion', 'executionMode', 'timeout' ]
};
const METHODS = [ 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS' ];
const DURATION_HEADERS = [ 'timeout', 'callbackTimeout', 'retryBackoff' ];
const RETRY_COUNT = /^([1-9]|10)$/;
const DECISION_VERSION = /^[1-9][0-9]*$/;

// Elements whose ioMapping may only declare outputs.
const OUTPUTS_ONLY = [ 'bpmn:StartEvent', 'bpmn:Task', 'bpmn:ScriptTask', 'bpmn:ReceiveTask', 'bpmn:BoundaryEvent', 'bpmn:IntermediateCatchEvent' ];

/** `{ 'bpmn:ServiceTask': { elements: Set<'TaskDefinition'…>, attrs: Set<'decisionRef'…> } }` */
const PLACEMENT = {};
for (const association of descriptor.associations || []) {
  const entry = PLACEMENT[association.type] = { elements: new Set(), attrs: new Set() };

  for (const property of association.properties) {
    if (property.isAttr) {
      entry.attrs.add(property.name);
    } else {
      entry.elements.add(property.type);
    }
  }
}

function lowerFirst(name) {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function shortType(node) {
  return lowerFirst(node.$type.replace(/^bpmn:/, ''));
}

function extensions(node, type) {
  const values = (node.extensionElements && node.extensionElements.values) || [];

  return values.filter(value => value.$instanceOf(type));
}

function headers(node) {
  const result = {};

  for (const taskHeaders of extensions(node, 'stateway:TaskHeaders')) {
    for (const header of taskHeaders.values || []) {
      result[header.key] = header.value;
    }
  }

  return result;
}

function isBadDuration(body) {
  return !DURATION.test(body) || body === 'P' || body.endsWith('T');
}

function isZeroDuration(body) {
  return DURATION.exec(body).slice(1).every(n => Number(n || 0) === 0);
}

function isBadBusinessDuration(body) {
  return !BUSINESS_DURATION.test(body) || isZeroDuration(body);
}

function isBadDate(body) {
  return !DATE.test(body) || Number.isNaN(new Date(body).getTime());
}

function isBadDueDate(value) {
  if (value.startsWith('P')) {
    return isBadDuration(value);
  }

  if (!DUE_DATE.test(value) || Number.isNaN(new Date(value).getTime())) {
    return true;
  }

  // JavaScript reads February 30 as March 2: check the day on its own.
  const day = value.slice(0, 10);
  return !new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

function timerError(name, body) {
  if (name === 'timeDuration') {
    return isBadDuration(body) && 'use an ISO 8601 duration with whole numbers (e.g. PT30M, P1DT2H, P2W, P1M)';
  }

  if (name === 'timeDate') {
    return isBadDate(body) && 'use an ISO 8601 date-time such as 2026-12-31T09:00:00Z';
  }

  if (!body.startsWith('R')) {
    return cronError(body);
  }

  const match = CYCLE.exec(body);

  if (!match) {
    return 'use an ISO 8601 repeating interval such as R3/PT1H, R/2026-12-31T09:00:00Z/P1D or R/PT1H/2026-12-31T18:00:00Z';
  }

  const [ , count, first, second ] = match;

  if (count !== '' && Number(count) < 1) {
    return 'the number of repetitions must be at least 1';
  }

  const parts = second === undefined ? [ first ] : [ first, second ];
  const durations = parts.filter(part => part.startsWith('P'));
  const dates = parts.filter(part => !part.startsWith('P'));
  const badDate = dates.find(isBadDate);

  if (badDate !== undefined) {
    return `"${badDate}" must be an ISO 8601 date-time`;
  }

  if (durations.length === 0) {
    return dates.length === 1
      ? 'the cycle needs an interval'
      : new Date(second) <= new Date(first) && 'the end must be after the start';
  }

  const badDuration = durations.find(isBadDuration);

  if (durations.length > 1 || badDuration !== undefined) {
    return `"${badDuration || second}" must be ${durations.length > 1 ? 'a date-time' : 'an ISO 8601 duration'}`;
  }

  return isZeroDuration(durations[0]) && 'the interval must be longer than zero';
}

function cronError(body) {
  const match = CRON.exec(body);

  if (!match) {
    return 'use an ISO 8601 repeating interval such as R3/PT1H, or a cron expression with exactly 5 fields (minute, hour, day of month, month, day of week; no seconds field)';
  }

  if (/(?<![A-Z])H(?![A-Z])/i.test(match[2])) {
    return 'the H (random value) cron token is not supported';
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: match[1] || 'UTC' });
  } catch {
    return `"${match[1]}" is not a known time zone; use an IANA name such as America/Sao_Paulo`;
  }

  return false;
}

function checkTimer(node, reporter) {
  const owner = node.$parent && node.$parent.id;

  for (const name of [ 'timeDuration', 'timeDate', 'timeCycle' ]) {
    const expression = node[name];

    if (!expression) {
      continue;
    }

    const body = (expression.body || '').trim();
    const error = timerError(name, body);

    if (error) {
      reporter.report(owner, `<${name}> "${body}" is not a valid Stateway timer: ${error} (variable expressions are not supported)`);
    }
  }
}

const BUSINESS_HINT = 'use whole days (P2D), or hours, minutes and seconds (PT4H30M), longer than zero';

function checkCalendarKey(node, key, reporter) {
  if (/\{\{|^\s*=/.test(key)) {
    reporter.report(node.id, `business calendar "${key}": write the key of the calendar itself, not an expression`);
  }
}

function checkBusinessCalendar(node, reporter) {
  for (const { key } of extensions(node, 'stateway:BusinessCalendar')) {
    if (!key) {
      reporter.report(node.id, '<stateway:businessCalendar> must set key');
      continue;
    }

    checkCalendarKey(node, key, reporter);

    const timer = (node.eventDefinitions || []).find(definition => definition.$instanceOf('bpmn:TimerEventDefinition'));

    if (!timer || !timer.timeDuration) {
      reporter.report(node.id, '<stateway:businessCalendar> only applies to a timer event with a timeDuration');
      continue;
    }

    const body = (timer.timeDuration.body || '').trim();

    if (isBadBusinessDuration(body)) {
      reporter.report(node.id, `<timeDuration> "${body}" cannot use a business calendar: ${BUSINESS_HINT}`);
    }
  }
}

function checkPlacement(node, reporter) {
  const allowed = PLACEMENT[node.$type] || { elements: new Set(), attrs: new Set() };

  for (const value of (node.extensionElements && node.extensionElements.values) || []) {
    if (!value.$type.startsWith('stateway:')) {
      continue;
    }

    const name = value.$type.replace(/^stateway:/, '');

    if (LEGACY_TYPES.includes(name)) {
      reporter.report(node.id, `<stateway:${lowerFirst(name)}> is a legacy alias; emit <stateway:ioMapping> instead`);
    } else if (!allowed.elements.has(name)) {
      reporter.report(node.id, `<stateway:${lowerFirst(name)}> is not allowed on a ${shortType(node)} (rejected at publish)`);
    }
  }

  for (const attr of Object.keys(node.$attrs || {})) {
    if (attr.startsWith('stateway:') && !allowed.attrs.has(attr.replace(/^stateway:/, ''))) {
      reporter.report(node.id, `${attr} is not allowed on a ${shortType(node)} (rejected at publish)`);
    }
  }
}

function checkIoMapping(node, reporter) {
  for (const ioMapping of extensions(node, 'stateway:IoMapping')) {
    const entries = [ ...(ioMapping.inputs || []), ...(ioMapping.outputs || []), ...(ioMapping.accepted || []) ];

    for (const entry of entries) {
      if (!entry.target) {
        reporter.report(node.id, '<stateway:ioMapping> entry without a target');
      } else if (!VARIABLE_NAME.test(entry.target)) {
        reporter.report(node.id, `ioMapping target "${entry.target}" must be a bare variable name (letters, digits, _ and $; no "variables." prefix, no dots)`);
      }

      if (entry.source === undefined) {
        reporter.report(node.id, '<stateway:ioMapping> entry without a source');
      }
    }

    if (OUTPUTS_ONLY.includes(node.$type) && (ioMapping.inputs || []).length) {
      reporter.report(node.id, `a ${shortType(node)} ioMapping may only declare outputs (inputs are rejected at publish)`);
    }

    if ((ioMapping.accepted || []).length) {
      const asyncService = node.$type === 'bpmn:ServiceTask' && headers(node).executionMode === 'async';

      if (!asyncService) {
        reporter.report(node.id, '<stateway:accepted> applies only to a serviceTask with executionMode="async"');
      }
    }
  }
}

function checkTaskHeaders(node, reporter) {
  const supported = HEADERS[node.$type];

  if (!supported) {
    return;
  }

  const taskHeaders = headers(node);

  for (const key of Object.keys(taskHeaders)) {
    if (key === 'retries') {
      reporter.report(node.id, 'the "retries" header is rejected: declare the "retryCount" task header, which counts the calls after the first one');
    } else if (!supported.includes(key)) {
      reporter.report(node.id, `task header "${key}" is not supported on a ${shortType(node)}; supported: ${supported.join(', ')}`);
    }
  }

  for (const key of DURATION_HEADERS) {
    const value = taskHeaders[key];
    const positiveMs = /^\d+$/.test(value || '') && Number(value) > 0;

    if (value !== undefined && !positiveMs && (!TIMEOUT.test(value) || isBadDuration(value) || isZeroDuration(value))) {
      reporter.report(node.id, `task header "${key}" "${value}" must be a positive number of milliseconds or an ISO 8601 duration (e.g. PT30S)`);
    }
  }

  if (node.$type === 'bpmn:BusinessRuleTask') {
    if (!node.get('stateway:decisionRef') && !taskHeaders.decisionKey) {
      reporter.report(node.id, 'businessRuleTask needs stateway:decisionRef (or a decisionKey task header)');
    }

    const version = node.get('stateway:decisionVersion') || taskHeaders.decisionVersion;

    if (version !== undefined && !DECISION_VERSION.test(version)) {
      reporter.report(node.id, `decisionVersion "${version}" must be a positive integer`);
    }

    if (taskHeaders.executionMode !== undefined && taskHeaders.executionMode !== 'sync') {
      reporter.report(node.id, 'businessRuleTask evaluation is always synchronous; executionMode may only be "sync"');
    }

    for (const key of [ 'timeout', 'executionMode' ]) {
      if (taskHeaders[key] !== undefined) {
        reporter.report(node.id, `task header "${key}" has no effect on a businessRuleTask; remove it`);
      }
    }

    for (const [ attribute, header ] of [ [ 'decisionRef', 'decisionKey' ], [ 'decisionVersion', 'decisionVersion' ] ]) {
      const declared = node.get(`stateway:${attribute}`);

      if (declared && taskHeaders[header] !== undefined && taskHeaders[header] !== declared) {
        reporter.report(node.id, `stateway:${attribute} "${declared}" and task header "${header}" "${taskHeaders[header]}" differ (rejected at publish); keep only the attribute`);
      }
    }

    return;
  }

  if (!taskHeaders.url) {
    reporter.report(node.id, `${shortType(node)} needs a "url" task header`);
  }

  if (taskHeaders.method !== undefined && !METHODS.includes(taskHeaders.method)) {
    reporter.report(node.id, `task header "method" must be one of ${METHODS.join(', ')}`);
  }

  if (taskHeaders.retryCount !== undefined && !RETRY_COUNT.test(taskHeaders.retryCount)) {
    reporter.report(node.id, `task header "retryCount" must be an integer from 1 to 10, got "${taskHeaders.retryCount}"`);
  }

  if (taskHeaders.retryBackoff !== undefined && taskHeaders.retryCount === undefined) {
    reporter.report(node.id, 'task header "retryBackoff" requires "retryCount"');
  }

  if (node.$type === 'bpmn:SendTask' && taskHeaders.callbackEvent !== undefined) {
    reporter.report(node.id, 'on a sendTask, task header "callbackEvent" is the former name of "responseEvent"; rename it');
  }

  if (node.$type !== 'bpmn:ServiceTask') {
    return;
  }

  const mode = taskHeaders.executionMode;

  if (mode !== undefined && ![ 'sync', 'async' ].includes(mode)) {
    reporter.report(node.id, `executionMode must be "sync" or "async", got "${mode}"`);
  }

  if (mode === 'async') {
    if (!taskHeaders.callbackEvent) {
      reporter.report(node.id, 'executionMode="async" requires a "callbackEvent" task header');
    }
  } else {
    for (const key of [ 'callbackEvent', 'callbackTimeout', 'callbackCorrelation' ]) {
      if (taskHeaders[key] !== undefined) {
        reporter.report(node.id, `task header "${key}" applies only with executionMode="async"`);
      }
    }
  }
}

function checkTaskDefinition(node, reporter) {
  for (const definition of extensions(node, 'stateway:TaskDefinition')) {
    if ('retries' in (definition.$attrs || {})) {
      reporter.report(node.id, 'retries on <stateway:taskDefinition> is rejected: declare the "retryCount" task header, which counts the calls after the first one');
    }

    if (definition.type !== 'http') {
      reporter.report(node.id, `<stateway:taskDefinition> type must be "http", got "${definition.type}"`);
    }
  }
}

function checkScriptTask(node, reporter) {
  const hasScript = Boolean(node.script && node.script.trim());

  if (hasScript && ![ 'javascript', 'text/javascript', 'application/javascript' ].includes((node.scriptFormat || '').trim().toLowerCase())) {
    reporter.report(node.id, '<script> requires scriptFormat="javascript", the only language Stateway runs');
  }

  if (!hasScript && (node.script !== undefined || node.scriptFormat !== undefined)) {
    reporter.report(node.id, 'scriptFormat without a <script> body is rejected at publish: write the code, or remove it');
  }

  if (!extensions(node, 'stateway:IoMapping').some(ioMapping => (ioMapping.outputs || []).length)) {
    reporter.report(node.id, 'scriptTask needs <stateway:ioMapping> with at least one <stateway:output> to compute');
  }
}

function checkMultiInstance(node, reporter) {
  const id = node.$parent && node.$parent.id;

  if (node.$parent && node.$parent.$type === 'bpmn:SubProcess') {
    reporter.report(id, 'multi-instance is not supported on an embedded subProcess; use a callActivity');
  }

  const declaresBehavior = (node.behavior && node.behavior !== 'All') ||
    (node.complexBehaviorDefinition || []).length > 0 ||
    node.oneBehaviorEventRef || node.noneBehaviorEventRef;

  if (declaresBehavior) {
    reporter.report(id, 'multi-instance behavior, complexBehaviorDefinition and behavior events are not supported');
  }

  if (node.$parent && node.$parent.$type === 'bpmn:ReceiveTask' &&
      !extensions(node.$parent, 'stateway:EventCorrelation').some(correlation => correlation.correlationCondition)) {
    reporter.report(id, 'multi-instance receiveTask without correlationCondition: each message completes the waiting instance with the lowest index, whatever its content (publish warning MI_RECEIVE_UNCORRELATED)');
  }

  if (!node.loopCardinality && !node.loopDataInputRef) {
    reporter.report(id, 'multi-instance needs <loopCardinality> or <loopDataInputRef>');
  }

  if (!node.loopDataOutputRef !== !node.outputDataItem) {
    reporter.report(id, 'multi-instance must declare <loopDataOutputRef> and <outputDataItem> together');
  }

  if (node.inputDataItem && !node.loopDataInputRef) {
    reporter.report(id, 'multi-instance <inputDataItem> needs <loopDataInputRef>');
  }

  for (const key of [ 'loopDataInputRef', 'loopDataOutputRef' ]) {
    const ref = node[key];

    if (ref && !ref.$instanceOf('bpmn:DataObject') && !ref.$instanceOf('bpmn:DataObjectReference')) {
      reporter.report(id, `multi-instance <${key}> must reference a dataObject or dataObjectReference by id`);
    }
  }

  for (const key of [ 'inputDataItem', 'outputDataItem' ]) {
    if (!node[key]) {
      continue;
    }

    const name = node[key].name;

    if (!name || !VARIABLE_NAME.test(name)) {
      reporter.report(id, `multi-instance <${key}> needs a name that is a valid variable name`);
    } else if (RESERVED_LOOP_NAMES.includes(name)) {
      reporter.report(id, `multi-instance <${key}> "${name}" is reserved (${RESERVED_LOOP_NAMES.join(', ')})`);
    }
  }

  if (node.inputDataItem && node.outputDataItem && node.inputDataItem.name === node.outputDataItem.name) {
    reporter.report(id, 'multi-instance <inputDataItem> and <outputDataItem> must be different variables');
  }
}

/** `message "x"` or `signal "x"`: what a catch event or receiveTask waits for (`undefined` for a timer). */
function awaitedName(node) {
  const correlation = extensions(node, 'stateway:EventCorrelation').find(({ eventName }) => eventName);

  if (correlation) {
    return `message "${correlation.eventName}"`;
  }

  for (const definition of [ node, ...(node.eventDefinitions || []) ]) {
    const ref = definition.messageRef || definition.signalRef;

    if (ref) {
      return `${definition.messageRef ? 'message' : 'signal'} "${ref.name || ref.id}"`;
    }
  }
}

function checkCorrelationCondition(node, reporter) {
  for (const { correlationCondition } of extensions(node, 'stateway:EventCorrelation')) {
    if (correlationCondition !== undefined && !node.$instanceOf('bpmn:ReceiveTask')) {
      reporter.report(node.id, `correlationCondition is only accepted on a receiveTask, not on a ${shortType(node)}`);
    }
  }
}

function checkReceiveTask(node, reporter) {
  if (node.instantiate) {
    reporter.report(node.id, 'a receiveTask with instantiate="true" is rejected: start the instance with POST /v1/instances');
  }

  if (!awaitedName(node)) {
    reporter.report(node.id, 'receiveTask needs a message name: messageRef or <stateway:eventCorrelation eventName="...">');
  }
}

function checkEventBasedGateway(node, reporter) {
  if (node.instantiate || node.eventGatewayType === 'Parallel') {
    reporter.report(node.id, 'an eventBasedGateway with instantiate="true" or eventGatewayType="Parallel" is rejected');
  }

  const targets = (node.outgoing || []).map(flow => flow.targetRef).filter(Boolean);
  const isReceive = target => target.$instanceOf('bpmn:ReceiveTask');
  const siblings = (node.$parent && node.$parent.flowElements) || [];
  const names = new Set();

  for (const target of targets) {
    if (!isReceive(target) && !target.$instanceOf('bpmn:IntermediateCatchEvent')) {
      reporter.report(node.id, `an eventBasedGateway can only lead to an intermediateCatchEvent or a receiveTask, not to "${target.id}" (${shortType(target)})`);
      continue;
    }

    if ((target.incoming || []).length > 1) {
      reporter.report(target.id, `"${target.id}" follows an eventBasedGateway, so it cannot have other incoming flows`);
    }

    if (isReceive(target) && (target.loopCharacteristics || siblings.some(element => element.attachedToRef === target))) {
      reporter.report(target.id, 'a receiveTask after an eventBasedGateway cannot be multi-instance or have boundary events; add the event as another path of the gateway');
    }

    const name = awaitedName(target);

    if (name && names.has(name)) {
      reporter.report(node.id, `the eventBasedGateway waits for the ${name} on more than one path`);
    }

    names.add(name);
  }

  if (targets.some(isReceive) && targets.some(target => !isReceive(target) && (awaitedName(target) || '').startsWith('message'))) {
    reporter.report(node.id, 'an eventBasedGateway cannot lead both to a receiveTask and to a message intermediateCatchEvent; use only one of them for messages');
  }
}

module.exports = function() {

  function check(node, reporter) {

    if (node.$instanceOf('bpmn:TimerEventDefinition')) {
      return checkTimer(node, reporter);
    }

    if (node.$instanceOf('bpmn:MultiInstanceLoopCharacteristics')) {
      return checkMultiInstance(node, reporter);
    }

    if (node.$instanceOf('bpmn:SequenceFlow')) {
      if (node.conditionExpression && node.sourceRef && node.sourceRef.$instanceOf('bpmn:ParallelGateway')) {
        reporter.report(node.id, 'a sequence flow leaving a parallelGateway cannot have a condition');
      }

      return;
    }

    if (!node.$instanceOf('bpmn:FlowNode')) {
      return;
    }

    checkPlacement(node, reporter);
    checkIoMapping(node, reporter);
    checkTaskHeaders(node, reporter);
    checkTaskDefinition(node, reporter);
    checkCorrelationCondition(node, reporter);
    checkBusinessCalendar(node, reporter);

    if (node.$instanceOf('bpmn:ReceiveTask')) {
      checkReceiveTask(node, reporter);
    }

    if (node.$instanceOf('bpmn:EventBasedGateway')) {
      checkEventBasedGateway(node, reporter);
    }

    if (node.$instanceOf('bpmn:ScriptTask')) {
      checkScriptTask(node, reporter);
    }

    const errorBoundaryOnSendTask = node.$instanceOf('bpmn:BoundaryEvent') &&
      node.attachedToRef && node.attachedToRef.$instanceOf('bpmn:SendTask') &&
      (node.eventDefinitions || []).some(definition => definition.$instanceOf('bpmn:ErrorEventDefinition'));

    if (errorBoundaryOnSendTask) {
      reporter.report(node.id, 'an error boundary on a sendTask is rejected: a send task completes on dispatch; use a serviceTask to catch failures');
    }

    if (node.$instanceOf('bpmn:UserTask')) {
      for (const assignment of extensions(node, 'stateway:AssignmentDefinition')) {
        if (!assignment.assignee && !assignment.candidateUsers && !assignment.candidateGroups) {
          reporter.report(node.id, '<stateway:assignmentDefinition> must set assignee, candidateUsers or candidateGroups (or be omitted)');
        }
      }

      for (const { dueDate, businessCalendar } of extensions(node, 'stateway:TaskSchedule')) {
        if (!dueDate) {
          reporter.report(node.id, '<stateway:taskSchedule> must set dueDate (or be omitted)');
        } else if (!dueDate.includes('{{') && isBadDueDate(dueDate)) {
          reporter.report(node.id, `taskSchedule dueDate "${dueDate}": use an ISO 8601 duration such as P2D, or a date-time with a time zone such as 2026-12-31T18:00:00-03:00`);
        } else if (businessCalendar && !dueDate.includes('{{') && isBadBusinessDuration(dueDate)) {
          reporter.report(node.id, `taskSchedule dueDate "${dueDate}" cannot use a business calendar: ${BUSINESS_HINT}`);
        }

        if (businessCalendar) {
          checkCalendarKey(node, businessCalendar, reporter);
        }
      }
    }
  }

  return { check };
};
