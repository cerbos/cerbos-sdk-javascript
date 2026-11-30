import { readdirSync } from "fs";
import { resolve } from "path";

import { UnsecuredJWT } from "jose";
import { compare as semverCompare, lte as semverLte } from "semver";
import { beforeAll, describe, expect, it } from "vitest";

import type {
  AccessLogEntry,
  CheckResourcesRequest,
  Client,
  DecisionLogEntry,
  DerivedRoles,
  InspectPoliciesResponse,
  ListAccessLogEntriesRequest,
  ListDecisionLogEntriesRequest,
  OutputResult,
  Peer,
  PlanResourcesRequest,
  PolicySource,
  PolicyStoreIntegrityViolation,
  Principal,
  RequestContext,
  ResourcePolicy,
  ValidationError,
} from "@cerbos/core";
import {
  Effect,
  InspectedAttributeKind,
  InspectedConstantKind,
  InspectedDerivedRoleKind,
  InspectedVariableKind,
  PlanExpression,
  PlanExpressionValue,
  PlanExpressionVariable,
  PlanKind,
  PolicyStoreIntegrityViolated,
  Status,
  ValidationErrorSource,
} from "@cerbos/core";
import { readPolicy, readSchema } from "@cerbos/files";
import { GRPC } from "@cerbos/grpc";
import { HTTP } from "@cerbos/http";

import {
  describeIfVersionIsAtLeast,
  grpcUserAgent,
  httpUserAgent,
  retry,
} from "../helpers.js";
import type { CerbosService, Ports } from "../servers.js";
import {
  adminCredentials,
  cerbosVersion,
  ports as serverPorts,
  tls,
  versionIsAtLeast,
} from "../servers.js";

const policiesDirectory = resolve(__dirname, "../../servers/policies");

const policiesVersion = readdirSync(policiesDirectory)
  .sort((a, b) => semverCompare(`${b}.0`, `${a}.0`))
  .find((version) => semverLte(`${version}.0-prelease`, cerbosVersion));

if (!policiesVersion) {
  throw new Error(
    `Couldn't determine policies version for Cerbos version ${cerbosVersion}`,
  );
}

describe("Client", () => {
  let ports: Ports;

  beforeAll(async () => {
    ports = await serverPorts();
  });

  describe("admin", () => {
    const cases = [
      {
        type: "gRPC",
        client: (service: CerbosService): Client =>
          new GRPC(`localhost:${ports[service].grpc}`, {
            adminCredentials,
            tls: tls(),
          }),
        expectedUserAgent: grpcUserAgent,
      },
      {
        type: "HTTP",
        client: (service: CerbosService): Client =>
          new HTTP(`https://localhost:${ports[service].http}`, {
            adminCredentials,
          }),
        expectedUserAgent: httpUserAgent,
      },
    ];

    describe.each(cases)("$type", ({ client: factory, expectedUserAgent }) => {
      let mutable: Client;
      let reloadable: Client;

      beforeAll(() => {
        mutable = factory("mutable");
        reloadable = factory("tls");
      });

      // Prior to 0.33.0, the minimum flushInterval for audit logs was 5s, which makes this painfully slow.
      describeIfVersionIsAtLeast("0.33.0", cerbosVersion)("audit logs", () => {
        const headers: HeadersInit = {
          Foo: "bar",
          "X-Forwarded-For": "1.1.1.1, 2.2.2.2, 3.3.3.3",
        };

        const principal = {
          id: "me@example.com",
          policyVersion: "1",
          scope: "test",
          roles: ["USER"],
          attr: {
            country: {
              alpha2: "",
              alpha3: "NZL",
            },
          },
        } satisfies Principal;

        const principalValidationError = {
          path: "/country/alpha2",
          message: "does not match pattern '[A-Z]{2}'",
          source: ValidationErrorSource.PRINCIPAL,
        } satisfies ValidationError;

        const claims = { delete: true };
        const token = new UnsecuredJWT(claims).encode();

        const requestContext: RequestContext | undefined = versionIsAtLeast(
          "0.51.0",
          cerbosVersion,
        )
          ? {
              annotations: {
                baz: { qux: 1234 },
              },
            }
          : undefined;

        const expectedMetadata: Record<string, string[]> = {
          foo: ["bar"],
        };

        const expectedPeer: Peer = {
          address: expect.stringMatching(/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/),
          authInfo: "",
          forwardedFor: expect.stringContaining("1.1.1.1, 2.2.2.2, 3.3.3.3"),
          userAgent: expectedUserAgent,
        };

        const expectedPolicySource: PolicySource | undefined = versionIsAtLeast(
          "0.46.0",
          cerbosVersion,
        )
          ? { kind: "disk", directory: "/policies" }
          : undefined;

        type WithTimestampMatcher<T> = Omit<T, "timestamp"> & {
          timestamp: ReturnType<typeof expect.any>;
        };

        interface AuditLogTestCase {
          expectedAccessLogEntry: WithTimestampMatcher<AccessLogEntry>;
          expectedDecisionLogEntry: WithTimestampMatcher<DecisionLogEntry>;
        }

        async function checkResourcesWithJWT(): Promise<AuditLogTestCase> {
          const request = {
            principal,
            resources: [
              {
                resource: {
                  kind: "document",
                  id: "mine",
                  policyVersion: "1",
                  scope: "test",
                  attr: {
                    owner: "me@example.com",
                  },
                },
                actions: ["view", "edit", "delete"],
              },
              {
                resource: {
                  kind: "document",
                  id: "theirs",
                  policyVersion: "1",
                  scope: "test",
                  attr: {
                    owner: "them@example.com",
                  },
                },
                actions: ["view", "edit", "delete"],
              },
              {
                resource: {
                  kind: "document",
                  id: "invalid",
                  policyVersion: "1",
                  scope: "test",
                  attr: {
                    owner: 123,
                  },
                },
                actions: ["view", "edit", "delete"],
              },
            ],
            auxData: { jwt: { token } },
            includeMetadata: true,
            requestId: "check-resources-jwt",
            requestContext,
          } satisfies CheckResourcesRequest;

          const response = await reloadable.checkResources(request, {
            headers,
          });

          const outputs: OutputResult[] = [
            {
              action: versionIsAtLeast("0.51.0", cerbosVersion) ? "delete" : "",
              source: "resource.document.v1#delete",
              value: "delete_allowed:me@example.com",
              error: undefined,
            },
          ];

          return {
            expectedAccessLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              method: "/cerbos.svc.v1.CerbosService/CheckResources",
              statusCode: Status.OK,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
            },
            expectedDecisionLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
              auditTrail: {
                effectivePolicies: {
                  "resource.document.v1": {
                    driver: "disk",
                    source: "document.yaml",
                  },
                  "resource.document.v1/test": {
                    driver: "disk",
                    source: "test/document.yaml",
                  },
                },
              },
              method: {
                name: "CheckResources",
                inputs: request.resources.map(({ resource, actions }) => ({
                  requestId: request.requestId,
                  principal,
                  resource,
                  actions,
                  auxData: { jwt: claims },
                })),
                outputs: [
                  {
                    requestId: request.requestId,
                    resourceId: "mine",
                    actions: {
                      view: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      edit: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      delete: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                    },
                    effectiveDerivedRoles: ["OWNER"],
                    validationErrors: [principalValidationError],
                    outputs,
                    evaluationErrors: [],
                  },
                  {
                    requestId: request.requestId,
                    resourceId: "theirs",
                    actions: {
                      view: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      edit: {
                        effect: Effect.DENY,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                      delete: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                    },
                    effectiveDerivedRoles: [],
                    validationErrors: [principalValidationError],
                    outputs,
                    evaluationErrors: [],
                  },
                  {
                    requestId: request.requestId,
                    resourceId: "invalid",
                    actions: {
                      view: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      edit: {
                        effect: Effect.DENY,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                      delete: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                    },
                    effectiveDerivedRoles: [],
                    validationErrors: [
                      principalValidationError,
                      {
                        path: "/owner",
                        message: "expected string, but got number",
                        source: ValidationErrorSource.RESOURCE,
                      },
                    ],
                    outputs,
                    evaluationErrors: [],
                  },
                ],
                error: undefined,
              },
            },
          };
        }

        async function checkResourcesWithJWTs(): Promise<AuditLogTestCase> {
          const request = {
            principal,
            resources: [
              {
                resource: {
                  kind: "document",
                  id: "mine",
                  policyVersion: "1",
                  scope: "test",
                  attr: {
                    owner: "me@example.com",
                  },
                },
                actions: ["view", "edit", "delete"],
              },
              {
                resource: {
                  kind: "document",
                  id: "theirs",
                  policyVersion: "1",
                  scope: "test",
                  attr: {
                    owner: "them@example.com",
                  },
                },
                actions: ["view", "edit", "delete"],
              },
              {
                resource: {
                  kind: "document",
                  id: "invalid",
                  policyVersion: "1",
                  scope: "test",
                  attr: {
                    owner: 123,
                  },
                },
                actions: ["view", "edit", "delete"],
              },
            ],
            auxData: { jwts: { app: { token } } },
            includeMetadata: true,
            requestId: "check-resources-jwts",
            requestContext,
          } satisfies CheckResourcesRequest;

          const response = await reloadable.checkResources(request, {
            headers,
          });

          const outputs: OutputResult[] = [
            {
              action: "delete",
              source: "resource.document.v1#delete",
              value: "delete_allowed:me@example.com",
              error: undefined,
            },
          ];

          return {
            expectedAccessLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              method: "/cerbos.svc.v1.CerbosService/CheckResources",
              statusCode: Status.OK,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
            },
            expectedDecisionLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
              auditTrail: {
                effectivePolicies: {
                  "resource.document.v1": {
                    driver: "disk",
                    source: "document.yaml",
                  },
                  "resource.document.v1/test": {
                    driver: "disk",
                    source: "test/document.yaml",
                  },
                },
              },
              method: {
                name: "CheckResources",
                inputs: request.resources.map(({ resource, actions }) => ({
                  requestId: request.requestId,
                  principal,
                  resource,
                  actions,
                  auxData: { jwts: { app: claims } },
                })),
                outputs: [
                  {
                    requestId: request.requestId,
                    resourceId: "mine",
                    actions: {
                      view: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      edit: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      delete: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                    },
                    effectiveDerivedRoles: ["OWNER"],
                    validationErrors: [principalValidationError],
                    outputs,
                    evaluationErrors: [],
                  },
                  {
                    requestId: request.requestId,
                    resourceId: "theirs",
                    actions: {
                      view: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      edit: {
                        effect: Effect.DENY,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                      delete: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                    },
                    effectiveDerivedRoles: [],
                    validationErrors: [principalValidationError],
                    outputs,
                    evaluationErrors: [],
                  },
                  {
                    requestId: request.requestId,
                    resourceId: "invalid",
                    actions: {
                      view: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "test",
                      },
                      edit: {
                        effect: Effect.DENY,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                      delete: {
                        effect: Effect.ALLOW,
                        policy: "resource.document.v1/test",
                        scope: "",
                      },
                    },
                    effectiveDerivedRoles: [],
                    validationErrors: [
                      principalValidationError,
                      {
                        path: "/owner",
                        message: "expected string, but got number",
                        source: ValidationErrorSource.RESOURCE,
                      },
                    ],
                    outputs,
                    evaluationErrors: [],
                  },
                ],
                error: undefined,
              },
            },
          };
        }

        async function planResourcesWithJWTUnconditional(): Promise<AuditLogTestCase> {
          const request = {
            principal,
            resource: {
              kind: "document",
              policyVersion: "1",
              scope: "test",
              attr: {
                owner: "me@example.com",
              },
            },
            action: "edit", // eslint-disable-line @typescript-eslint/no-deprecated
            auxData: { jwt: { token } },
            includeMetadata: true,
            requestId: "plan-resources-jwt-unconditional",
            requestContext,
          } satisfies PlanResourcesRequest;

          const response = await reloadable.planResources(request, {
            headers,
          });

          return {
            expectedAccessLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              method: "/cerbos.svc.v1.CerbosService/PlanResources",
              statusCode: Status.OK,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
            },
            expectedDecisionLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
              auditTrail: {
                effectivePolicies: {
                  "resource.document.v1": {
                    driver: "disk",
                    source: "document.yaml",
                  },
                  "resource.document.v1/test": {
                    driver: "disk",
                    source: "test/document.yaml",
                  },
                },
              },
              method: {
                name: "PlanResources",
                input: {
                  requestId: request.requestId,
                  principal,
                  resource: request.resource,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  auxData: { jwt: claims },
                },
                output: {
                  requestId: request.requestId,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  policyVersion: "1",
                  scope: "test",
                  validationErrors: [principalValidationError],
                  evaluationErrors: [],
                  kind: PlanKind.ALWAYS_ALLOWED,
                },
                error: undefined,
              },
            },
          };
        }

        async function planResourcesWithJWTsUnconditional(): Promise<AuditLogTestCase> {
          const request = {
            principal,
            resource: {
              kind: "document",
              policyVersion: "1",
              scope: "test",
              attr: {
                owner: "me@example.com",
              },
            },
            action: "edit", // eslint-disable-line @typescript-eslint/no-deprecated
            auxData: { jwts: { app: { token } } },
            includeMetadata: true,
            requestId: "plan-resources-jwts-unconditional",
            requestContext,
          } satisfies PlanResourcesRequest;

          const response = await reloadable.planResources(request, {
            headers,
          });

          return {
            expectedAccessLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              method: "/cerbos.svc.v1.CerbosService/PlanResources",
              statusCode: Status.OK,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
            },
            expectedDecisionLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
              auditTrail: {
                effectivePolicies: {
                  "resource.document.v1": {
                    driver: "disk",
                    source: "document.yaml",
                  },
                  "resource.document.v1/test": {
                    driver: "disk",
                    source: "test/document.yaml",
                  },
                },
              },
              method: {
                name: "PlanResources",
                input: {
                  requestId: request.requestId,
                  principal,
                  resource: request.resource,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  auxData: { jwts: { app: claims } },
                },
                output: {
                  requestId: request.requestId,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  policyVersion: "1",
                  scope: "test",
                  validationErrors: [principalValidationError],
                  evaluationErrors: [],
                  kind: PlanKind.ALWAYS_ALLOWED,
                },
                error: undefined,
              },
            },
          };
        }

        async function planResourcesWithJWTConditional(): Promise<AuditLogTestCase> {
          const request = {
            principal,
            resource: {
              kind: "document",
              policyVersion: "1",
              scope: "test",
              attr: {},
            },
            action: "edit", // eslint-disable-line @typescript-eslint/no-deprecated
            auxData: { jwt: { token } },
            includeMetadata: true,
            requestId: "plan-resources-jwt-conditional",
            requestContext,
          } satisfies PlanResourcesRequest;

          const response = await reloadable.planResources(request, {
            headers,
          });

          return {
            expectedAccessLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              method: "/cerbos.svc.v1.CerbosService/PlanResources",
              statusCode: Status.OK,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
            },
            expectedDecisionLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
              auditTrail: {
                effectivePolicies: {
                  "resource.document.v1": {
                    driver: "disk",
                    source: "document.yaml",
                  },
                  "resource.document.v1/test": {
                    driver: "disk",
                    source: "test/document.yaml",
                  },
                },
              },
              method: {
                name: "PlanResources",
                input: {
                  requestId: request.requestId,
                  principal,
                  resource: request.resource,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  auxData: { jwt: claims },
                },
                output: {
                  requestId: request.requestId,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  policyVersion: "1",
                  scope: "test",
                  validationErrors: [principalValidationError],
                  evaluationErrors: [],
                  kind: PlanKind.CONDITIONAL,
                  condition: new PlanExpression("eq", [
                    new PlanExpressionVariable("request.resource.attr.owner"),
                    new PlanExpressionValue("me@example.com"),
                  ]),
                  conditionString:
                    '(eq request.resource.attr.owner "me@example.com")',
                },
                error: undefined,
              },
            },
          };
        }

        async function planResourcesWithJWTsConditional(): Promise<AuditLogTestCase> {
          const request = {
            principal,
            resource: {
              kind: "document",
              policyVersion: "1",
              scope: "test",
              attr: {},
            },
            action: "edit", // eslint-disable-line @typescript-eslint/no-deprecated
            auxData: { jwts: { app: { token } } },
            includeMetadata: true,
            requestId: "plan-resources-jwts-conditional",
            requestContext,
          } satisfies PlanResourcesRequest;

          const response = await reloadable.planResources(request, {
            headers,
          });

          return {
            expectedAccessLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              method: "/cerbos.svc.v1.CerbosService/PlanResources",
              statusCode: Status.OK,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
            },
            expectedDecisionLogEntry: {
              callId: response.cerbosCallId,
              timestamp: expect.any(Date),
              peer: expectedPeer,
              metadata: expectedMetadata,
              oversized: false,
              policySource: expectedPolicySource,
              requestContext,
              auditTrail: {
                effectivePolicies: {
                  "resource.document.v1": {
                    driver: "disk",
                    source: "document.yaml",
                  },
                  "resource.document.v1/test": {
                    driver: "disk",
                    source: "test/document.yaml",
                  },
                },
              },
              method: {
                name: "PlanResources",
                input: {
                  requestId: request.requestId,
                  principal,
                  resource: request.resource,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  auxData: { jwts: { app: claims } },
                },
                output: {
                  requestId: request.requestId,
                  action: request.action, // eslint-disable-line @typescript-eslint/no-deprecated
                  actions: [request.action],
                  policyVersion: "1",
                  scope: "test",
                  validationErrors: [principalValidationError],
                  evaluationErrors: [],
                  kind: PlanKind.CONDITIONAL,
                  condition: new PlanExpression("eq", [
                    new PlanExpressionVariable("request.resource.attr.owner"),
                    new PlanExpressionValue("me@example.com"),
                  ]),
                  conditionString:
                    '(eq request.resource.attr.owner "me@example.com")',
                },
                error: undefined,
              },
            },
          };
        }

        const cases: [string, () => Promise<AuditLogTestCase>][] = [
          ["checkResources with JWT", checkResourcesWithJWT],
          [
            "planResources with JWT (unconditional)",
            planResourcesWithJWTUnconditional,
          ],
          [
            "planResources with JWT (conditional)",
            planResourcesWithJWTConditional,
          ],
        ];

        if (versionIsAtLeast("0.55.0", cerbosVersion)) {
          cases.push(
            ["checkResources with JWTs", checkResourcesWithJWTs],
            [
              "planResources with JWTs (unconditional)",
              planResourcesWithJWTsUnconditional,
            ],
            [
              "planResources with JWTs (conditional)",
              planResourcesWithJWTsConditional,
            ],
          );
        }

        describe.each(cases)("%s", (_, testCaseFactory) => {
          let testCase: AuditLogTestCase;
          let sent: Date;
          let received: Date;
          let found = false;

          async function retryUntilFound(
            fn: () => Promise<void>,
          ): Promise<void> {
            await retry({ attempts: found ? 1 : 10, delay: 250 }, fn);
            found = true;
          }

          beforeAll(async () => {
            sent = new Date();
            testCase = await testCaseFactory();
            received = new Date();
          });

          describe("getAccessLogEntry", () => {
            it("looks up an access log entry by call ID", async () => {
              await retryUntilFound(async () => {
                const entry = await reloadable.getAccessLogEntry(
                  testCase.expectedAccessLogEntry.callId,
                );

                expect(entry).toEqual(testCase.expectedAccessLogEntry);
              });
            });
          });

          describe("getDecisionLogEntry", () => {
            it("looks up an decision log entry by call ID", async () => {
              await retryUntilFound(async () => {
                const entry = await reloadable.getDecisionLogEntry(
                  testCase.expectedDecisionLogEntry.callId,
                );

                expect(entry).toEqual(testCase.expectedDecisionLogEntry);
              });
            });
          });

          describe("listAccessLogEntries", () => {
            async function expectListAccessLogEntries(
              request: ListAccessLogEntriesRequest,
            ): Promise<void> {
              await retryUntilFound(async () => {
                const expected = testCase.expectedAccessLogEntry;

                for await (const entry of reloadable.listAccessLogEntries(
                  request,
                )) {
                  if (entry.callId === expected.callId) {
                    expect(entry).toEqual(expected);
                    return;
                  }
                }

                throw new Error(
                  `Access log entry with call ID ${expected.callId} not listed`,
                );
              });
            }

            describe("between", () => {
              it("returns entries between timestamps", async () => {
                await expectListAccessLogEntries({
                  filter: { start: sent, end: received },
                });
              });
            });

            describe("since", () => {
              it("returns entries within a duration", async () => {
                await expectListAccessLogEntries({
                  filter: { since: 5 + (Date.now() - sent.getTime()) / 1000 },
                });
              });
            });

            describe("tail", () => {
              it("returns the last N entries", async () => {
                await expectListAccessLogEntries({
                  filter: { tail: 100 },
                });
              });
            });
          });

          describe("listDecisionLogEntries", () => {
            async function expectListDecisionLogEntries(
              request: ListDecisionLogEntriesRequest,
            ): Promise<void> {
              await retryUntilFound(async () => {
                const expected = testCase.expectedDecisionLogEntry;

                for await (const entry of reloadable.listDecisionLogEntries(
                  request,
                )) {
                  if (entry.callId === expected.callId) {
                    expect(entry).toEqual(expected);
                    return;
                  }
                }

                throw new Error(
                  `Decision log entry with call ID ${expected.callId} not listed`,
                );
              });
            }

            describe("between", () => {
              it("returns entries between timestamps", async () => {
                await expectListDecisionLogEntries({
                  filter: { start: sent, end: received },
                });
              });
            });

            describe("since", () => {
              it("returns entries within a duration", async () => {
                await expectListDecisionLogEntries({
                  filter: { since: 5 + (Date.now() - sent.getTime()) / 1000 },
                });
              });
            });

            describe("tail", () => {
              it("returns the last N entries", async () => {
                await expectListDecisionLogEntries({
                  filter: { tail: 100 },
                });
              });
            });
          });
        });
      });

      describe("addOrUpdatePolicies / listPolicies / getPolicy / disablePolicy / enablePolicy / deletePolicy", () => {
        it.each([
          {
            source: "defined inline",
            id: "derived_roles.owner",
            policy: {
              derivedRoles: {
                name: "owner",
                definitions: [
                  {
                    name: "OWNER",
                    parentRoles: ["USER"],
                    condition: {
                      match: {
                        expr: "request.resource.attr.owner == request.principal.id",
                      },
                    },
                  },
                ],
              },
            } satisfies DerivedRoles,
          },
          {
            source: "parsed from YAML",
            id: "resource.document.v1",
            policy: readPolicy(
              `${policiesDirectory}/${policiesVersion}/document.yaml`,
            ),
          },
        ])("round-trips a policy $source", async ({ id, policy }) => {
          await mutable.addOrUpdatePolicies({
            policies: [await policy],
          });

          const { ids } = await mutable.listPolicies();
          expect(ids).toContain(id);

          const roundTrippedPolicy = await mutable.getPolicy(id);
          expect(roundTrippedPolicy).toMatchObject({
            ...(await policy),
            metadata: {
              storeIdentifer: id,
              storeIdentifier: id,
            },
          });

          if (versionIsAtLeast("0.26.0", cerbosVersion)) {
            const disabled = await mutable.disablePolicy(id);
            expect(disabled).toBe(true);

            let { ids } = await mutable.listPolicies();
            expect(ids).not.toContain(id);

            ({ ids } = await mutable.listPolicies({ includeDisabled: true }));
            expect(ids).toContain(id);

            const enabled = await mutable.enablePolicy(id);
            expect(enabled).toBe(true);

            ({ ids } = await mutable.listPolicies());
            expect(ids).toContain(id);

            if (versionIsAtLeast("0.51.0", cerbosVersion)) {
              const deleted = await mutable.deletePolicy(id);
              expect(deleted).toBe(true);

              ({ ids } = await mutable.listPolicies({ includeDisabled: true }));
              expect(ids).not.toContain(id);
            }
          }
        });
      });

      describeIfVersionIsAtLeast("0.51.0", cerbosVersion)(
        "integrity violations",
        () => {
          describe.each(["delete", "disable"] as const)("%s", (action) => {
            it("throws if removing policy breaks scope chain", async () => {
              await mutable.addOrUpdatePolicies({
                policies: [
                  {
                    resourcePolicy: {
                      resource: "inScopeChain",
                      version: "1",
                      rules: [],
                    },
                  } satisfies ResourcePolicy,
                  {
                    resourcePolicy: {
                      resource: "inScopeChain",
                      version: "1",
                      scope: "foo",
                      rules: [],
                    },
                  } satisfies ResourcePolicy,
                ],
              });

              try {
                await mutable[`${action}Policy`]("resource.inScopeChain.v1");
                expect.unreachable();
              } catch (error) {
                expect(error).toBeInstanceOf(PolicyStoreIntegrityViolated);
                expect(error).toMatchObject({
                  code: Status.INVALID_ARGUMENT,
                  details: `Failed to ${action} policies`,
                  violations: {
                    "resource.inScopeChain.v1": {
                      breaksScopeChain: {
                        descendants: ["resource.inScopeChain.v1/foo"],
                      },
                      requiredByOtherPolicies: undefined,
                    } satisfies PolicyStoreIntegrityViolation,
                  },
                });
              }
            });

            it("throws if policy is required by others", async () => {
              await mutable.addOrUpdatePolicies({
                policies: [
                  {
                    derivedRoles: {
                      name: "dependency",
                      definitions: [
                        {
                          name: "foo",
                          parentRoles: ["bar"],
                        },
                      ],
                    },
                  } satisfies DerivedRoles,
                  {
                    resourcePolicy: {
                      resource: "dependent",
                      version: "1",
                      importDerivedRoles: ["dependency"],
                      rules: [],
                    },
                  } satisfies ResourcePolicy,
                ],
              });

              try {
                await mutable[`${action}Policy`]("derived_roles.dependency");
                expect.unreachable();
              } catch (error) {
                expect(error).toBeInstanceOf(PolicyStoreIntegrityViolated);
                expect(error).toMatchObject({
                  code: Status.INVALID_ARGUMENT,
                  details: `Failed to ${action} policies`,
                  violations: {
                    "derived_roles.dependency": {
                      breaksScopeChain: undefined,
                      requiredByOtherPolicies: {
                        dependents: ["resource.dependent.v1"],
                      },
                    } satisfies PolicyStoreIntegrityViolation,
                  },
                });
              }
            });
          });
        },
      );

      describe("addOrUpdateSchema / listSchemas / getSchema / deleteSchema", () => {
        const definition = {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            owner: { type: "string" },
          },
        };

        it.each([
          {
            source: "defined inline",
            schema: {
              id: "inline",
              definition,
            },
          },
          {
            source: "from a string",
            schema: {
              id: "string",
              definition: JSON.stringify(definition),
            },
          },
          {
            source: "from a buffer",
            schema: {
              id: "buffer",
              definition: Buffer.from(JSON.stringify(definition)),
            },
          },
          {
            source: "from a file",
            schema: readSchema(
              `${policiesDirectory}/${policiesVersion}/_schemas/document.json`,
              { id: "file" },
            ),
          },
        ])("round-trips a schema $source", async ({ schema }) => {
          const { id } = await schema;
          await mutable.addOrUpdateSchemas({
            schemas: [await schema],
          });

          const { ids } = await mutable.listSchemas();
          expect(ids).toContain(id);

          const roundTrippedSchema = await mutable.getSchema(id);
          expect(roundTrippedSchema?.id).toEqual(id);
          expect(roundTrippedSchema?.definition.toObject()).toEqual(definition);

          const deleted = await mutable.deleteSchema(id);
          expect(deleted).toBe(versionIsAtLeast("0.25.0", cerbosVersion));

          const { ids: remainingIds } = await mutable.listSchemas();
          expect(remainingIds).not.toContain(id);
        });
      });

      describeIfVersionIsAtLeast("0.35.0", cerbosVersion)(
        "inspectPolicies",
        () => {
          it("returns policy details", async () => {
            const { policies } = await reloadable.inspectPolicies();

            if (cerbosVersion === "0.37.0") {
              for (const policy of Object.values(policies)) {
                policy.variables.sort((a, b) => a.name.localeCompare(b.name));
              }
            }

            expect(policies).toEqual(expectedInspectedPolicies());
          });
        },
      );

      describeIfVersionIsAtLeast("0.51.0", cerbosVersion)(
        "purgeStoreRevisions",
        () => {
          it("purges revisions from the store", async () => {
            await expect(
              mutable.purgeStoreRevisions({ keepLast: 1 }),
            ).resolves.toBeUndefined();
          });
        },
      );

      describe("reloadStore", () => {
        it("reloads the store", async () => {
          await expect(
            reloadable.reloadStore({ wait: true }),
          ).resolves.toBeUndefined();
        });
      });
    });
  });
});

function expectedInspectedPolicies(): InspectPoliciesResponse["policies"] {
  if (versionIsAtLeast("0.55.0", cerbosVersion)) {
    return {
      "derived_roles.owner": {
        id: "owner.yaml",
        actions: [],
        attributes: [
          {
            kind: InspectedAttributeKind.RESOURCE,
            name: "owner",
          },
        ],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.EXPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
      "resource.document.v1": {
        id: "document.yaml",
        actions: ["delete"],
        attributes: [],
        constants: [
          {
            kind: InspectedConstantKind.LOCAL,
            name: "output",
            value: "delete_allowed:%s",
            source: "resource.document.v1",
            used: true,
          },
        ],
        derivedRoles: [],
        variables: [
          {
            kind: InspectedVariableKind.LOCAL,
            name: "allow_deletion",
            definition:
              "globals.allow_deletion && (\n  (has(request.aux_data.jwt) && request.aux_data.jwt.delete) ||\n  request.aux_data.jwts.app.claims.delete\n)",
            source: "resource.document.v1",
            used: true,
          },
        ],
      },
      "resource.document.v1/test": {
        id: "test/document.yaml",
        actions: ["edit", "view"],
        attributes: [],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.IMPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
    };
  }

  if (versionIsAtLeast("0.40.0", cerbosVersion)) {
    return {
      "derived_roles.owner": {
        id: "owner.yaml",
        actions: [],
        attributes: [
          {
            kind: InspectedAttributeKind.RESOURCE,
            name: "owner",
          },
        ],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.EXPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
      "resource.document.v1": {
        id: "document.yaml",
        actions: ["delete"],
        attributes: [],
        constants: [
          {
            kind: InspectedConstantKind.LOCAL,
            name: "output",
            value: "delete_allowed:%s",
            source: "resource.document.v1",
            used: true,
          },
        ],
        derivedRoles: [],
        variables: [
          {
            kind: InspectedVariableKind.LOCAL,
            name: "allow_deletion",
            definition: "globals.allow_deletion && request.aux_data.jwt.delete",
            source: "resource.document.v1",
            used: true,
          },
        ],
      },
      "resource.document.v1/test": {
        id: "test/document.yaml",
        actions: ["edit", "view"],
        attributes: [],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.IMPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
    };
  }

  if (versionIsAtLeast("0.38.0", cerbosVersion)) {
    return {
      "derived_roles.owner": {
        id: "owner.yaml",
        actions: [],
        attributes: [
          {
            kind: InspectedAttributeKind.RESOURCE,
            name: "owner",
          },
        ],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.EXPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
      "resource.document.v1": {
        id: "document.yaml",
        actions: ["delete"],
        attributes: [],
        constants: [],
        derivedRoles: [],
        variables: [
          {
            kind: InspectedVariableKind.LOCAL,
            name: "allow_deletion",
            definition: "globals.allow_deletion && request.aux_data.jwt.delete",
            source: "resource.document.v1",
            used: true,
          },
          {
            kind: InspectedVariableKind.LOCAL,
            name: "output",
            definition: '"delete_allowed"',
            source: "resource.document.v1",
            used: false,
          },
        ],
      },
      "resource.document.v1/test": {
        id: "test/document.yaml",
        actions: ["edit", "view"],
        attributes: [],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.IMPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
    };
  }

  if (versionIsAtLeast("0.37.0", cerbosVersion)) {
    return {
      "derived_roles.owner": {
        id: "owner.yaml",
        actions: [],
        attributes: [],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.EXPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
      "resource.document.v1": {
        id: "document.yaml",
        actions: ["delete"],
        attributes: [],
        constants: [],
        derivedRoles: [],
        variables: [
          {
            kind: InspectedVariableKind.LOCAL,
            name: "allow_deletion",
            definition: "globals.allow_deletion && request.aux_data.jwt.delete",
            source: "resource.document.v1",
            used: true,
          },
          {
            kind: InspectedVariableKind.LOCAL,
            name: "output",
            definition: '"delete_allowed"',
            source: "resource.document.v1",
            used: false,
          },
        ],
      },
      "resource.document.v1/test": {
        id: "test/document.yaml",
        actions: ["edit", "view"],
        attributes: [],
        constants: [],
        derivedRoles: [
          {
            kind: InspectedDerivedRoleKind.IMPORTED,
            name: "OWNER",
            source: "derived_roles.owner",
          },
        ],
        variables: [],
      },
    };
  }

  return {
    "resource.document.v1": {
      id: "",
      actions: ["delete"],
      attributes: [],
      constants: [],
      derivedRoles: [],
      variables: [],
    },
    "resource.document.v1/test": {
      id: "",
      actions: ["edit", "view"],
      attributes: [],
      constants: [],
      derivedRoles: [],
      variables: [],
    },
  };
}
