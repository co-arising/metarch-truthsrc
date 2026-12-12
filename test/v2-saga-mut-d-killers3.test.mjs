// Saga mutation batch D (3/3): survivor round 2 — rich canonical variants for
// scala-domain / readside / interfaces-authz / orchestration + family guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as domainEntity from '../lib/v2/targets/scala-play/families/domain-entity.mjs';
import * as invRules from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';
import {
  normalizeStepOutcomes, derivePipelineSpecs, deriveEffectSpecs, emitV1OrchestrationSuite,
} from '../lib/v2/targets/scala-play/orchestration.mjs';
import { derivePolicySpecs, emitV1PolicySuite } from '../lib/v2/targets/scala-play/policy.mjs';
import { emitV1ReadsideSuite, compileReadsideFoldExpr, resolveReadsideEventMappings } from '../lib/v2/targets/scala-play/readside.mjs';
import { emitV1BlockC } from '../lib/v2/targets/scala-play/block-c-persistence.mjs';
import { emitV1BlockD } from '../lib/v2/targets/scala-play/block-d-bootstrap.mjs';
import { emitV1ApiAuthSuite } from '../lib/v2/targets/scala-play/api-auth.mjs';
import {
  dispVoFieldExpr, renderBridgeExternCallArg, emitStrictInterfacesAndAuthz,
} from '../lib/v2/targets/scala-play/interfaces-authz-play.mjs';
import { scalaStrictCodegenPlugin, collectAggregateHostFnDecls } from '../lib/v2/targets/scala-play/scala-domain.mjs';

const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const EXPECTED_DIGESTS = {
 "bridge-matrix": "d86c77055ccedeb5e2b6dee22b66a27f23d934fd55b89d94c71055bbaa3b745b",
 "de-five-fields": "5fa26ef5226cd7a2b860e66bd5e5eb3e2948cf46a68c4af1eb857622026ebba8",
 "de-four-fields": "a054811c59b22b5bd23c4924d5d2e0be2359dccd05f34922444fd3f0ffb9dc8e",
 "de-long-fields": "b610ea33ff301f33946eb3fb6712ee6965e591b39a11104b7558e04e6999a483",
 "de-rich3": "5b71bda1e387d04c43a4721371fffc60fd5b0e6b9dd5d79515487d7d33e59f36",
 "disp-vo-matrix": "31abbc254c6b5a08ca68b4667fee4665493fc8b11c795e34d9a9ef63ca126f83",
 "fold-exprs": "240782f715d112e920de9b083b7a7ab08ff9f8a7b2a9094347a4a3cc2fd2d6db",
 "host-decls-none": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "host-decls-rich": "44c4c6b6ec5beb2fc7b6f425cf6a4132b7060af70591dc2b4a065151a7ecbc69",
 "ir-four-params": "1e227132202c24632b190983df922aff111c7eb0582b448f27de25080296e23c",
 "ir-guard-text-0": "03f385fd7575fa719e9f1319427d5918632527fd39ef5f3b87f1d69c3229411a",
 "ir-guard-text-1": "b3ee3cfd8ec8a8a7510564e59e1429d2d6e0cf55a8e5fca3bad69000b8847268",
 "ir-guard-text-2": "ed7940eaf129b1f07e3fe415ead6a44b023b12ed433ce358d9dad0a0462c56db",
 "ir-guard-text-3": "6a2e84a89fd296acc2f82b9f86dc3469d4223c7ffc046403f8a2439ab201cd96",
 "ir-guard-text-4": "9288b08cfa4241c36f4c70cc858c1b15eabb2d4e8d21e2bb5152eb0d0324e4b4",
 "ir-guard-text-5": "3f567321867893e22219b95d5b6dbb6fc1da257d61d3cb3d8b44da1265735083",
 "ir-guard-text-6": "7787d6fd34b59db4a7ea53fd6dfa59e946f744b0921b41a5cefc266ee2563f36",
 "ir-guard-text-7": "b71a5cf53b66e978aa0aca190e527e6352b253d883f22124db440f646a2b4447",
 "ir-long-params": "80675ce738ff350c963640a935d63f65f2a95aa5e515f623f241e889a38250fe",
 "ir-rich3": "d19a4b184af851b536443de020d2b715d61e97c0e120e381e2b8abd4f819a87c",
 "outcomes-matrix": "6d8612e316f8cdd4af9580697e314feb839477c7287274467fe85dadbd19eedc",
 "rich-apiauth": "dd662e4d310b964002943eda13f6c7f40146d6d0c8a91f1a1c840297edfdc910",
 "rich-blockc": "c0372789907bae1e61b5db92af41742c6b0fb9d3bf752a8b09944f938aba10ef",
 "rich-blockd": "7fbd34cacf7d0ae4f97a93a000fb92637544b743ae468d843d64052e6ffaf031",
 "rich-blockd-mysql": "daf7a83607e50fe6e83ddd2cd4107a6a6b04da11dd1190c053d05fe39b5d0845",
 "rich-effects": "21ec87b2b01c81e1244de08199dcd9ead7578e92b1bc69a5829f9b43133d957e",
 "rich-interfaces": "6d1f8a300bdb9fdc232c01ca0cf3e4aec758a9614f26da22ff586762ba427295",
 "rich-mappings": "ca4f0090d74de10d610c33bd9cd4904fdcff93a01c1cb8f2ed90ebe2504da792",
 "rich-mappings-diag": "aac0a1866789766248303783d8519fc2929fb57665fab0d24ce66312ade3a6bb",
 "rich-orch": "2187a91b58d28ae3de77308e2c3ffb35750c7cbb94977f10baae110619a65b3c",
 "rich-pipelines": "055797b914eb8df76427d0cde5c26523c198e134c67ea3ce4116c77c98ae1dbb",
 "rich-plugin": "6634f58a1be460384ec1fd43e0819629e946fa12078ae367f2d48bb3c4910595",
 "rich-plugin-mysql": "6634f58a1be460384ec1fd43e0819629e946fa12078ae367f2d48bb3c4910595",
 "rich-plugin-nokernel": "2343839f89318971585b2331eee731dba98b7462fbfcea1da4de478188550078",
 "rich-policy": "70053c471234f8845d4fdaf681fbbc4804abc9551a3e906a2c63dfee6a40e97c",
 "rich-policy-specs": "1fe768f014a307f25979e9363ef902821abfcfa167aae63ba14437a0eca0e19a",
 "rich-readside": "3b2f244f79fd6f1333863cbc463dc596b70e7411f079cc1f75e5cb10cc4a92b6",
 "rich-readside-mysql": "b244f7d5cd07f51d308f90a9b5754367ec77864e04637ab9cd3b0cddb47ed377",
 "sparse-bare-apiauth": "4103c392146e0e0014948566ad704d76b867b25abe78bf5239d5c2c014830a8a",
 "sparse-bare-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-bare-blockd": "022233ae1743127c13553dfa6d9fb5a4a2966363952a628bd0bddf181f32762c",
 "sparse-bare-effects": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-bare-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-bare-orch": "490d99dec54e4f3c2a7510f9775dea5ed9a7fd9c89b3d75c558297cd13437ff1",
 "sparse-bare-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-bare-plugin": "0f6b7a1fb9273870a45a3487eb8c7419c6f4f8c731077c18eaf2849ddffc3fe1",
 "sparse-bare-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-bare-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-contextOnly-apiauth": "29178e4ec1dc5599b41178b46e802d1cd19dd8fcce27c08cecb92e2e39f4735e",
 "sparse-contextOnly-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-contextOnly-blockd": "6b0e41f9323115ea7dcd9f57f79dc2b433e50071c3d88889feb7eadf9bc313a7",
 "sparse-contextOnly-effects": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-contextOnly-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-contextOnly-orch": "490d99dec54e4f3c2a7510f9775dea5ed9a7fd9c89b3d75c558297cd13437ff1",
 "sparse-contextOnly-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-contextOnly-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-contextOnly-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-effectOnly-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "sparse-effectOnly-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-effectOnly-blockd": "e3917e0d38181cc03c9107425914a596b12fb7bee4b08aca4e4f4b15cf1aed0b",
 "sparse-effectOnly-effects": "2b5c75a5ea3b36ec2c214a5017a1d0bf55661282987c91f2ad26c361868bbad3",
 "sparse-effectOnly-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-effectOnly-orch": "7e9b65d7e8ffe138e6c4c709853a4c2b760bcf72c3cbc2baae6cd9fe45e083bc",
 "sparse-effectOnly-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-effectOnly-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-effectOnly-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-noAggCmds-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "sparse-noAggCmds-blockc": "f58e1fd53d7ef647bee6bd56644c07203baafa9431990fc773bb613d0002596a",
 "sparse-noAggCmds-blockd": "41579447b24727dbb403aabae6eaa3fd6120bf91541d28d166f080f38ef0800e",
 "sparse-noAggCmds-effects": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-noAggCmds-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-noAggCmds-orch": "490d99dec54e4f3c2a7510f9775dea5ed9a7fd9c89b3d75c558297cd13437ff1",
 "sparse-noAggCmds-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-noAggCmds-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-noAggCmds-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-sagaOnly-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "sparse-sagaOnly-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-sagaOnly-blockd": "3b572f573764964e60ac0c3f1c67244774b2de81b47c55488703ad0cc8857f9f",
 "sparse-sagaOnly-effects": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-sagaOnly-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-sagaOnly-orch": "6afabeb02c43b5aa1ac82ab7d70098a0329b2ea4af2769eb3b2a817538349504",
 "sparse-sagaOnly-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-sagaOnly-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-sagaOnly-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-structuresOnly-apiauth": "4103c392146e0e0014948566ad704d76b867b25abe78bf5239d5c2c014830a8a",
 "sparse-structuresOnly-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-structuresOnly-blockd": "022233ae1743127c13553dfa6d9fb5a4a2966363952a628bd0bddf181f32762c",
 "sparse-structuresOnly-effects": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-structuresOnly-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-structuresOnly-orch": "490d99dec54e4f3c2a7510f9775dea5ed9a7fd9c89b3d75c558297cd13437ff1",
 "sparse-structuresOnly-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-structuresOnly-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-structuresOnly-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-subdomainOnly-apiauth": "1611af831b3542db02fa2e2dc5828c8f638cfdb6a12e519c7af4aac3b1cfbd77",
 "sparse-subdomainOnly-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-subdomainOnly-blockd": "b45b0e88b39ab1556dbe93db034470aa0f3e73e8ec14420ed49ce2f4e14f90d2",
 "sparse-subdomainOnly-effects": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-subdomainOnly-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-subdomainOnly-orch": "490d99dec54e4f3c2a7510f9775dea5ed9a7fd9c89b3d75c558297cd13437ff1",
 "sparse-subdomainOnly-pipelines": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "sparse-subdomainOnly-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-subdomainOnly-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "sparse-top-plugin": "0f6b7a1fb9273870a45a3487eb8c7419c6f4f8c731077c18eaf2849ddffc3fe1",
 "sparse-topLevel-apiauth": "4103c392146e0e0014948566ad704d76b867b25abe78bf5239d5c2c014830a8a",
 "sparse-topLevel-blockc": "795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8",
 "sparse-topLevel-blockd": "19da0dfee607b5273d65bfaf58f1faa2579248a8c05de6ba2d6d4574ac7d7187",
 "sparse-topLevel-effects": "9bbdf78c89364dbef935e2149b0af5af5e4a7f6e8bfad63bbbf05b7427a91ca2",
 "sparse-topLevel-interfaces": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "sparse-topLevel-orch": "2d539eb8ce82b229b7cdec19840afea71230b661ec4e285e404081e675c4b09d",
 "sparse-topLevel-pipelines": "aa3c4bcb36eb9f2e1e52d5f2b5983db27b10d96e2a2a16c8de1629a75b0bbdf7",
 "sparse-topLevel-policy": "56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d",
 "sparse-topLevel-readside": "e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f",
 "de-solo-other-map-value": "0fc1a717e82e3f1ad1bbf1b1dd56171dffbbecb7a2ab56dae543aa40d472aade",
 "de-solo-other-nominal": "bd5f2d718db85f5e145d35ff1d1bf15700c963c0b84f5ffe1c10eb5ce23d1140",
 "de-solo-other-record-own-arg": "0207082bb62c788e5581a6f78d861140da7a24157ec1945a7ef0a62a537ee568",
 "de-solo-other-sequence": "43b97893cfb971abf5a176822753bc0c6ea3c96e162ff581cd4a4221230c936c",
 "de-solo-own-map-key": "26eea53d2691439237efc80367336b853709bdd5809cf54d1509010827cb560d",
 "de-solo-own-nominal": "5c0f7b67cb82c41fb49a9d1f701500090c39cfac0529e8862ade24e355215fa6",
 "de-solo-own-optional": "c2a071da8cf9b725756cb60fc2e40fd270503f00778be378c3f262ba7a791b89",
 "de-solo-own-wrapper-lit": "31c09a3c6858e1190f56d3b65cffddb4ca5fb8988605cb2488707215c51a78c7",
 "de-solo-plain": "772dc3e94ee2b527f8df4e15366c248ec53f8e168c5fd9e728abf99ba0a24caf",
 "fold-exprs-2": "fe345c91b66c325a8753be2df6a2fe7c8a315004e45a9ba2f814f59c7c0992e5",
 "host-decls-matrix": "39f82987f69e2bac510e2e2f9341e37b044764620af5c0fb36f5da89f1dc3055",
 "ir-solo-other-map-value": "b1bb2a3f0dd0b1afc0cf0a3ce7d46377dcfc1ab1a2eec09d3b3ea1f6adba1d2d",
 "ir-solo-other-sequence": "303d931f36b068c9a0a561c82079c0e5f1290a3d0aed8d668022421b12b79647",
 "ir-solo-own-map-key": "bf4a20ea477c7f927020be244a0f2c6e87ee235f46bdf590bb7e34a3a072fcfd",
 "ir-solo-own-optional": "cdaa83c4b06bcf3130a172f33436d9b86cd705199b9a6c6642b78205423e7649",
 "ir-solo-plain": "fe609ac9d3f42c34f225f49d31b80ea1dfa1f91de56cf6919ea5e02fd72f2d5e",
 "orch-derive-2": "d66c857b529aa1b5e2e85295195dda833987e1bb6de940d2e084518c16f69a3b",
 "orch-nocmds": "8a04d634c01a5b89ec6f733dbdc2f855013532c97af84d1e26421702d62d3bbd",
 "pdp-noOwnerNoEnts": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "pdp-noOwnerNoEnts-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "pdp-noOwnerNoEnts-blockd": "76a6b9ae9367007717cfb386adc395f4363a9361c13e098847e6fce119ad264d",
 "pdp-noResource": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "pdp-noResource-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "pdp-noResource-blockd": "76a6b9ae9367007717cfb386adc395f4363a9361c13e098847e6fce119ad264d",
 "pdp-ownerEnts": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "pdp-ownerEnts-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "pdp-ownerEnts-blockd": "76a6b9ae9367007717cfb386adc395f4363a9361c13e098847e6fce119ad264d",
 "pdp-publicEnts": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "pdp-publicEnts-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "pdp-publicEnts-blockd": "76a6b9ae9367007717cfb386adc395f4363a9361c13e098847e6fce119ad264d",
 "pdp-rbacRowKey": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "pdp-rbacRowKey-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "pdp-rbacRowKey-blockd": "76a6b9ae9367007717cfb386adc395f4363a9361c13e098847e6fce119ad264d",
 "pdp-rbacRowNoKey": "49ed758015ae675ce4c2bce9914bc720d8d6b25d1e294c0998e6012246e2b709",
 "pdp-rbacRowNoKey-apiauth": "c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9",
 "pdp-rbacRowNoKey-blockd": "76a6b9ae9367007717cfb386adc395f4363a9361c13e098847e6fce119ad264d",
 "plugin-nosys": "73ddd571d2e7ac109e44df233115c382ca53d0a9a491e7c71e19ef9cba095ac0",
 "plugin-profile": "6634f58a1be460384ec1fd43e0819629e946fa12078ae367f2d48bb3c4910595",
 "rm-derived": "4d60903adea01f49f2e22115500f5e2c39a02ba3ea11bca810db35e364f195aa",
 "rm-derived-diag": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "rm-derived-map": "4bc250c7fa5c9c8cb4ef713f8a5981b2e1c235cff414c92bf68ee8dbd5e58d25",
 "rm-idField": "4a455f2f34157c0cb321a0377c414ea6c98f3bccf4e12f49d0583fbb80723407",
 "rm-idField-diag": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "rm-idField-map": "b328b43ff1627fe307ec0d9e204976f7bf6a1ea329abbc4faa52ffaffb9cdb4e",
 "rm-noIdentity": "f64f7a542f027d3e6b098ad188714e551188de413aa2390f05019ee508a8335c",
 "rm-noIdentity-diag": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "rm-noIdentity-map": "105bddd8014b95cb928a51376480fd5712b8634b737b01728a62b2b96b8fd7ff",
 "rm-persistenceTaken": "91d73769459a40b4fa282d1a1b0980795aa55ff3d822ecb0d83185cd158b0ced",
 "rm-persistenceTaken-diag": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "rm-persistenceTaken-map": "849aa091420c8a3aaa00f716919c85ecf1d2ed48da7d9c09c3a52226aba14749",
 "rm-tenantOnly": "087c7867c598f43f73db8149a049f3c1045b54e38af326a1060b2e87d55ba271",
 "rm-tenantOnly-diag": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "rm-tenantOnly-map": "4bc250c7fa5c9c8cb4ef713f8a5981b2e1c235cff414c92bf68ee8dbd5e58d25",
 "rm-xxxId": "7e054f4d00b482a5bdbcc33490c042351aa83d091ea53d1474d218085264b554",
 "rm-xxxId-diag": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
 "rm-xxxId-map": "abd4585ec2df7ad8de0377b687029d00ef50e7d33972b7100ff248757cdaf60f",
 "plugin-twice": "474a8cf19a24d8d691f11b958510f4088c68901dd292ca0c5d7731246c8cd84f"
};
const EXPECTED_ERRORS = {
 "de-agg-0": "DE_INPUT: aggregates[0] must be an object",
 "de-agg-1": "DE_INPUT: aggregates[0] must be an object",
 "de-agg-2": "DE_INPUT: aggregates[0] must be an object",
 "de-agg-3": "DE_INPUT: aggregates[0] must be an object",
 "de-default-0": "DE_INPUT: aggregates[0] fields[0] default must be a literal AST object",
 "de-default-1": "DE_INPUT: aggregates[0] fields[0] default must be a literal AST object",
 "de-default-2": "DE_INPUT: aggregates[0] fields[0] default must be a literal AST object",
 "de-default-3": "DE_INPUT: aggregates[0] fields[0] default must be a literal AST object",
 "de-event-0": "DE_INPUT: aggregates[0] events[0] must be an object",
 "de-event-1": "DE_INPUT: aggregates[0] events[0] must be an object",
 "de-event-2": "DE_INPUT: aggregates[0] events[0] must be an object",
 "de-event-3": "DE_INPUT: aggregates[0] events[0] must be an object",
 "de-event-source-0": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-1": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-2": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-3": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-4": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-5": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-6": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-7": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-8": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-event-source-9": "DE_INPUT: aggregates[0] events[0] source must carry a {document, pointer} knowledge source",
 "de-field-0": "DE_INPUT: aggregates[0] fields[0] must be an object",
 "de-field-1": "DE_INPUT: aggregates[0] fields[0] must be an object",
 "de-field-2": "DE_INPUT: aggregates[0] fields[0] must be an object",
 "de-field-3": "DE_INPUT: aggregates[0] fields[0] must be an object",
 "de-field-source-0": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-1": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-2": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-3": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-4": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-5": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-6": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-7": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-8": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-field-source-9": "DE_INPUT: aggregates[0] fields[0] source must carry a {document, pointer} knowledge source",
 "de-input-0": "DE_INPUT: input must be an object",
 "de-input-1": "DE_INPUT: input must be an object",
 "de-input-2": "DE_INPUT: input must be an object",
 "de-input-3": "DE_INPUT: input must be an object",
 "de-map-entry-0": "DE_INPUT: aggregates[0] fields[9] default.entries[0] must be an object",
 "de-map-entry-1": "DE_INPUT: aggregates[0] fields[9] default.entries[0] must be an object",
 "de-map-entry-2": "DE_INPUT: aggregates[0] fields[9] default.entries[0] must be an object",
 "de-map-entry-3": "DE_INPUT: aggregates[0] fields[9] default.entries[0] must be an object",
 "de-slot-0": "DE_INPUT: aggregates[0] events[0] slots[0] must be an object",
 "de-slot-1": "DE_INPUT: aggregates[0] events[0] slots[0] must be an object",
 "de-slot-2": "DE_INPUT: aggregates[0] events[0] slots[0] must be an object",
 "de-slot-3": "DE_INPUT: aggregates[0] events[0] slots[0] must be an object",
 "de-slot-type-0": "DE_INPUT: aggregates[0] events[0] slots[0] valueType must be a type tree",
 "de-slot-type-1": "DE_INPUT: aggregates[0] events[0] slots[0] valueType must be a type tree",
 "de-slot-type-2": "DE_INPUT: aggregates[0] events[0] slots[0] valueType must be a type tree",
 "de-slot-type-3": "DE_INPUT: aggregates[0] events[0] slots[0] valueType must be a type tree",
 "de-source-0": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-1": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-2": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-3": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-4": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-5": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-6": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-7": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-8": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-source-9": "DE_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "de-type-0": "DE_INPUT: aggregates[0] fields[0] type must be a type tree",
 "de-type-1": "DE_INPUT: aggregates[0] fields[0] type must be a type tree",
 "de-type-2": "DE_INPUT: aggregates[0] fields[0] type must be a type tree",
 "de-type-3": "DE_INPUT: aggregates[0] fields[0] type must be a type tree",
 "ir-agg-0": "RULES_INPUT: aggregates[0] must be an object",
 "ir-agg-1": "RULES_INPUT: aggregates[0] must be an object",
 "ir-agg-2": "RULES_INPUT: aggregates[0] must be an object",
 "ir-agg-3": "RULES_INPUT: aggregates[0] must be an object",
 "ir-check-0": "RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] must be an object",
 "ir-check-1": "RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] must be an object",
 "ir-check-2": "RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] must be an object",
 "ir-check-3": "RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] must be an object",
 "ir-cmd-0": "Cannot read properties of null (reading 'command')",
 "ir-cmd-1": "RULES_INPUT: aggregates[0].commands[0] command must be nonempty text",
 "ir-cmd-2": "RULES_INPUT: aggregates[0].commands[0] command must be nonempty text",
 "ir-cmd-3": "RULES_INPUT: aggregates[0].commands[0] command must be nonempty text",
 "ir-cmd-source-0": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-1": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-2": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-3": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-4": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-5": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-6": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-7": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-8": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-cmd-source-9": "RULES_INPUT: aggregates[0].commands[0] source must carry a {document, pointer} knowledge source",
 "ir-event-0": "RULES_INPUT: aggregates[0].commands[0] events[0] must be an object",
 "ir-event-1": "RULES_INPUT: aggregates[0].commands[0] events[0] must be an object",
 "ir-event-2": "RULES_INPUT: aggregates[0].commands[0] events[0] must be an object",
 "ir-event-3": "RULES_INPUT: aggregates[0].commands[0] events[0] must be an object",
 "ir-guard-0": "Cannot read properties of null (reading 'text')",
 "ir-guard-1": "RULES_INPUT: aggregates[0].commands[0] guards[0] text must be nonempty text",
 "ir-guard-2": "RULES_INPUT: aggregates[0].commands[0] guards[0] text must be nonempty text",
 "ir-guard-3": "RULES_INPUT: aggregates[0].commands[0] guards[0] text must be nonempty text",
 "ir-guard-source-0": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-1": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-2": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-3": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-4": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-5": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-6": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-7": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-8": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-guard-source-9": "RULES_INPUT: aggregates[0].commands[0] guards[0] source must carry a {document, pointer} knowledge source",
 "ir-input-0": "RULES_INPUT: input must be an object",
 "ir-input-1": "RULES_INPUT: input must be an object",
 "ir-input-2": "RULES_INPUT: input must be an object",
 "ir-input-3": "RULES_INPUT: input must be an object",
 "ir-param-0": "RULES_INPUT: aggregates[0].commands[0] parameters[0] must be an object",
 "ir-param-1": "RULES_INPUT: aggregates[0].commands[0] parameters[0] must be an object",
 "ir-param-2": "RULES_INPUT: aggregates[0].commands[0] parameters[0] must be an object",
 "ir-param-3": "RULES_INPUT: aggregates[0].commands[0] parameters[0] must be an object",
 "ir-param-type-0": "RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType must be a type tree",
 "ir-param-type-1": "RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType must be a type tree",
 "ir-param-type-2": "RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType must be a type tree",
 "ir-param-type-3": "RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType must be a type tree",
 "ir-postcond-0": "RULES_INPUT: aggregates[0].eventPostconditions[0] must be an object",
 "ir-postcond-1": "RULES_INPUT: aggregates[0].eventPostconditions[0] must be an object",
 "ir-postcond-2": "RULES_INPUT: aggregates[0].eventPostconditions[0] must be an object",
 "ir-postcond-3": "RULES_INPUT: aggregates[0].eventPostconditions[0] must be an object",
 "ir-producer-0": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer must be an expression object",
 "ir-producer-1": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer must be an expression object",
 "ir-producer-2": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer must be an expression object",
 "ir-producer-3": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer must be an expression object",
 "ir-slot-0": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0] must be an object",
 "ir-slot-1": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0] must be an object",
 "ir-slot-2": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0] must be an object",
 "ir-slot-3": "RULES_INPUT: aggregates[0].commands[0] events[0] slots[0] must be an object",
 "ir-source-0": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-1": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-2": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-3": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-4": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-5": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-6": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-7": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-8": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source",
 "ir-source-9": "RULES_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source"
};
function expectDigest(label, value) {
  assert.equal(digest(value), EXPECTED_DIGESTS[label], label);
}
function expectError(label, fn) {
  assert.throws(fn, e => e instanceof Error && e.message === EXPECTED_ERRORS[label], label);
}
const src = { document: 'demo/shop', pointer: '/aggregates/Order' };

// ---------- rich canonical ----------
const STR = { kind: 'string' }; const INT = { kind: 'int' }; const BOOL = { kind: 'bool' };
const DEC2 = { kind: 'decimal', scale: 2 }; const DEC0 = { kind: 'decimal', scale: 0 };
const DEC8 = { kind: 'decimal', scale: 8 }; const DECBAD = { kind: 'decimal', scale: -1 };
const DECFRAC = { kind: 'decimal', scale: 2.5 };
const rec = typeName => ({ kind: 'record', typeName });
const opt = element => ({ kind: 'optional', element });
const seq = element => ({ kind: 'sequence', element });
const map = (key, value) => ({ kind: 'map', key, value });
const fld = (name, resolvedType, extra = {}) => ({ name, type: 'String', resolvedType, ...extra });
const cmp = (op, l, r) => ({ kind: 'compare', op, left: l, right: r });
const vr = name => ({ kind: 'var', name });
const num = (value, scale = 0) => ({ kind: 'number', value, scale });

function rich() {
  return {
    schemaVersion: 'co-arising.canonical-v2/v1',
    system: 'demo', context: 'shop', canonicalSha256: 'sha-mut-d3',
    runtime: { sqlDialect: 'postgresql' },
    structures: {
      writeAuthority: 'postgres-outbox', outboxTopic: 'order-events', stateApi: true,
      exactTypes: [
        { name: 'Money', form: 'unit-decimal', scale: 2, precision: 38, units: ['CNY', 'USD'] },
        { name: 'Price', form: 'unit-decimal', amountField: 'amt', unitField: 'ccy', scale: 0, units: [] },
        { name: 'Ratio', form: 'decimal', scale: 4, precision: 20 },
        { name: 'Score', form: 'decimal' },
        { name: 'Weird', form: 'unit-decimal', scale: -1, precision: 0, units: 'CNY' },
        { name: 'Frac', form: 'decimal', scale: 2.5, precision: 1.5, amountField: 'valAmount' },
      ],
      valueObjects: [
        { name: 'Address', fields: [fld('city', STR), fld('money', rec('Money')), fld('tags', seq(STR))] },
        { name: 'EmptyVo', fields: [] },
        { name: 'NoFieldsVo' },
        { name: 'OrderAcknowledgement', fields: [fld('orderId', STR)] },
        { name: 'NestedVo', fields: [
          fld('addr', rec('Address')), fld('maybe', opt(rec('Address'))),
          fld('counts', map(STR, rec('Money'))), fld('items', seq(opt(rec('Money')))),
        ] },
      ],
      ports: [
        { name: 'OrderApi', operations: [
          { name: 'getOrder', callerKind: 'human',
            authz: { mode: 'rbac', action: 'order:read', scope: 'tenant', allowedRoles: ['admin'],
              resource: { type: 'order', ownerField: 'ownerId', ownerPrincipalKey: 'uid' },
              entitlements: [{ code: 'vip', matchParam: 'orderId' }, { code: 'beta' }],
              rowScope: { kind: 'tenant', matchField: 'tenantId', principalKey: 'tid' },
              requiresEntitlement: [{ code: 'vip', matchParam: 'orderId' }, { code: 'beta' }],
              bindPrincipal: [{ field: 'tenantId', from: 'tenant' }] },
            parameters: [fld('orderId', STR), fld('limit', opt(INT)), fld('money', rec('Money'))] },
          { name: 'listOrders', callerKind: 'human',
            authz: { mode: 'rbac', action: 'order:list', scope: 'tenant', allowedRoles: ['ops'],
              resource: { type: 'order' },
              rowScope: { kind: 'global', matchField: 'tenantId' } },
            parameters: [fld('cursor', opt(STR))] },
          { name: 'ping', callerKind: 'anonymous', authz: { mode: 'public', action: 'order:ping' }, parameters: [] },
          { name: 'approve',
            authz: { mode: 'external-pdp', scope: 'global', policyRef: 'opa/order',
              resource: { type: 'order', ownerField: 'ownerId' },
              entitlements: [{ code: 'approver' }] },
            parameters: [fld('orderId', STR)] },
          { name: 'place', callerKind: 'human', parameters: [fld('orderId', STR), fld('addr', rec('Address'))] },
        ] },
        { name: 'EmptyApi', operations: [] },
        { name: 'NoOpsApi' },
      ],
      aggregates: [
        { name: 'Order', aliases: ['order', 'state'], idField: 'orderId', typedId: true,
          entityIdFields: ['orderId', 'tenantId'], tagCount: 8,
          stateFields: [
            fld('orderId', STR, { defaultValue: '' }),
            fld('tenantId', STR, { defaultValue: 't-1' }),
            fld('amount', DEC2, { defaultValue: '0.00' }),
            fld('quantity', INT, { defaultValue: 0 }),
            fld('rush', BOOL, { defaultValue: false }),
            fld('money', rec('Money')),
            fld('price', rec('Price')),
            fld('address', rec('Address')),
            fld('note', opt(STR)),
            fld('maybeMoney', opt(rec('Money'))),
            fld('tags', seq(STR)),
            fld('items', seq(opt(rec('Money')))),
            fld('counts', map(STR, INT)),
            fld('moneyMap', map(STR, rec('Money'))),
            fld('ratio', DEC8, { defaultValue: '0' }),
            fld('weird', DECBAD),
            fld('frac', DECFRAC),
            fld('status', STR, { defaultValue: 'open "x"\nsecond line' }),
            fld('memo', STR, { defaultValue: 'say "hi"' }),
            fld('winPath', STR, { defaultValue: 'a\\b' }),
            fld('plain', STR, { defaultValue: 'x' }),
          ],
          commands: [
            { name: 'PlaceOrder', produces: ['OrderPlaced'], parameters: [
              fld('orderId', STR), fld('amount', DEC2), fld('quantity', INT), fld('rush', BOOL),
              fld('money', rec('Money')), fld('address', rec('Address')), fld('note', opt(STR)),
              fld('tags', seq(STR)), fld('counts', map(STR, INT))] },
            { name: 'CancelOrder', produces: ['OrderCancelled'], parameters: [fld('orderId', STR)] },
            { name: 'PingOrder', produces: ['OrderPinged'] },
            { name: 'AdjustOrder', produces: ['OrderPlaced'], parameters: [
              fld('money', rec('Money')), fld('note', opt(STR))] },
          ],
          events: [
            { name: 'OrderPlaced', fields: [
              fld('orderId', STR), fld('amount', DEC2), fld('quantity', INT), fld('rush', BOOL),
              fld('money', rec('Money')), fld('address', rec('Address')), fld('note', opt(STR)),
              fld('tags', seq(STR)), fld('counts', map(STR, rec('Money')))] },
            { name: 'OrderCancelled', fields: [fld('orderId', STR), fld('reason', STR)] },
            { name: 'OrderPinged', fields: [] },
          ],
          deadlines: [
            { name: 'payTimeout', triggerCommand: 'PlaceOrder',
              commandArgs: { orderId: 'o-9', amount: '5.00', quantity: 2.7, rush: true, note: null, money: '9.99' } },
            { name: 'remind', triggerCommand: 'CancelOrder', commandArgs: { orderId: null } },
            { name: 'ghostDl', triggerCommand: 'Nope', commandArgs: { x: 1 } },
            { name: 'bare' },
            { name: 'weirdArgs', triggerCommand: 'PingOrder', commandArgs: 'x' },
          ],
          externalProducers: [
            { id: 'ext-paid', event: 'OrderPlaced', fromContext: 'billing', identityKeys: [] },
            { name: 'ext-shipped', targetEvent: 'OrderCancelled',
              identityKeys: [{ member: 'orderId', unwrapDepth: 0 }] },
            { id: 'ext-bare' },
            {},
          ] },
        { name: 'Stock', aliases: ['stock', 'state'], idField: 'sku',
          stateFields: [fld('sku', STR, { defaultValue: '' }), fld('available', INT, { defaultValue: 0 }),
            fld('reserved', map(STR, INT))],
          commands: [
            { name: 'ReserveStock', produces: ['StockReserved'], parameters: [fld('sku', STR), fld('quantity', INT)] },
            { name: 'ReleaseStock', produces: ['StockReleased'], parameters: [fld('sku', STR)] },
          ],
          events: [
            { name: 'StockReserved', fields: [fld('sku', STR), fld('quantity', INT)] },
            { name: 'StockReleased', fields: [fld('sku', STR)] },
          ] },
        { name: 'Ghost', aliases: ['ghost'] },
        { name: 'Bare' },
      ],
      stories: [
        { name: 'PlaceOrderStory', parameters: [fld('orderId', STR), fld('amount', DEC2)],
          dispatches: ['Order.PlaceOrder'], pins: [],
          callerContract: { forbiddenUntrustedFields: ['tenantId'] }, coversUseCases: ['UC1'] },
        { name: 'Fulfillment', ports: [], responses: [], pins: ['receipt'],
          dispatches: ['Order.CancelOrder', 'Stock.ReleaseStock'] },
        { name: 'DotStory', dispatches: ['.', 'Order.PlaceOrder', 'NoDot'] },
      ],
      readModels: [
        { name: 'OrderSummaryView', sourceAggregate: 'Order',
          sourceEvents: ['OrderPlaced', 'OrderCancelled', 'Stock.StockReserved', 'Ghost.Nope'],
          fields: [
            fld('orderId', STR, { source: 'aggregateIdentity' }),
            fld('amount', DEC2, { source: 'stateField:amount' }),
            fld('quantity', INT, { source: 'stateField:quantity' }),
            fld('rush', BOOL, { source: 'eventField:OrderPlaced.rush' }),
            fld('money', rec('Money'), { source: 'stateField:money' }),
            fld('price', rec('Price'), { source: 'stateField:price' }),
            fld('address', rec('Address'), { source: 'stateField:address' }),
            fld('nested', rec('NestedVo'), { source: 'stateField:nested' }),
            fld('emptyVo', rec('EmptyVo'), { source: 'stateField:emptyVo' }),
            fld('unknown', rec('Unknown'), { source: 'computed' }),
            fld('note', opt(STR), { source: 'eventField:Order.OrderPlaced.note' }),
            fld('maybeMoney', opt(rec('Money')), { source: 'stateField:maybeMoney' }),
            fld('tags', seq(STR), { source: 'stateField:tags' }),
            fld('items', seq(opt(rec('Money'))), { source: 'stateField:items' }),
            fld('counts', map(STR, INT), { source: 'stateField:counts' }),
            fld('moneyMap', map(STR, rec('Money')), { source: 'stateField:moneyMap' }),
            fld('ratio', DEC8, { source: 'stateField:ratio' }),
            fld('zeroDec', DEC0, { source: 'computed' }),
            fld('weird', DECBAD, { source: 'computed' }),
            fld('frac', DECFRAC, { source: 'computed' }),
            fld('deep', opt(seq(opt(rec('Address')))), { source: 'computed' }),
            { name: 'untyped', type: 'String', source: 'computed' },
            fld('sku', STR, { source: 'eventField:StockReserved.sku' }),
          ],
          queries: [
            { name: 'byOrder', parameters: [fld('orderId', STR), fld('money', rec('Money')),
              fld('addr', opt(rec('Address'))), fld('tags', seq(STR)), fld('counts', map(STR, INT))] },
            { name: 'bigOrders', parameters: [fld('minAmount', DEC2), fld('limit', INT)] },
            { name: 'all' },
          ] },
        { name: 'StockView', sourceAggregate: 'Stock', fields: [
          fld('sku', STR, { source: 'aggregateIdentity' }),
          fld('available', INT, { source: 'stateField:available' })] },
        { name: 'OrphanView', fields: [fld('id', STR, { source: 'aggregateIdentity' })] },
        { name: 'EmptyView', fields: [] },
        { name: 'NoFieldsView' },
      ],
      sagas: [
        { name: 'checkout-saga', description: 'Checkout flow', triggerEvent: 'CheckoutStarted', steps: [
          'ReserveStock',
          { name: 'charge', target: 'Order.PlaceOrder', compensation: 'Order.CancelOrder',
            outcomes: ['ok->continue', 'denied->compensate', '->retry', 'lonely', '',
              { code: 'review', action: 'manual' }, { outcome: 'late', onOutcome: 'retry' },
              { name: 'named' }, {}] },
          { command: 'Stock.ReserveStock', compensate: 'Stock.ReleaseStock' },
          {},
        ] },
        { name: 'empty-saga' },
        { name: 'no-desc-saga', steps: [{ target: 'Order.CancelOrder' }] },
      ],
      pipelines: [
        { name: 'checkout-flow', admission: 'fifo', stages: [
          'reserve-stock', { id: 'pay', target: 'Order.PlaceOrder' },
          { name: 'ship', command: 'Stock.ReserveStock' }, { invokeSaga: 'checkout-saga' }, {}] },
        { id: 'nightly', steps: [{ name: 'sweep' }], admission: { max: 3 }, trigger: 'NightlyTick' },
        { stages: [] },
        { name: 'empty-stages', stages: [], steps: ['only-step'] },
      ],
      effects: [
        { name: 'payment-gateway', protocol: 'exactly-once', operations: ['charge', 'reconcile'] },
        { name: 'mailer' },
        { name: 'Effect', operations: ['run'] },
      ],
      externContracts: [
        { name: 'creditCheck', ownerPort: 'OrderApi', returnsResolvedType: BOOL,
          params: [{ name: 'orderId', resolvedType: STR }, { name: 'money', resolvedType: rec('Money') },
            { name: 'addr', resolvedType: opt(rec('Address')) }, { name: 'tags', resolvedType: seq(STR) },
            { name: 'counts', resolvedType: map(STR, INT) }],
          protocol: { transport: 'https', outcomeMapping: [
            { when: { default: true }, result: 'approved', semantics: 'ok' },
            { when: { field: 'code', in: ['A', 'B'] }, result: 'review' },
            { when: { field: 'code' }, result: 'denied' }],
            retries: { max: 3, backoff: 'exp' },
            mq: { channel: 'orders', channelKind: 'topic', direction: 'out', delivery: 'at-least-once',
              dlq: { channel: 'orders-dlq', maxRedeliveries: 5 },
              outbox: { tableKey: 'id', aggregateId: 'orderId' },
              inbox: { dedupKeyField: 'msgId', ttl: '7d' } },
            wire: { format: 'json', envelope: ['id', 'ts'], bodyFields: ['orderId'], responseFields: ['ok'] } } },
        { name: 'existsCheck', returnsResolvedType: BOOL, params: [] },
        { name: 'recordedCheck', returnsResolvedType: BOOL },
        { name: 'alreadyCheck', returnsResolvedType: DEC2, params: [{ name: 'amount', resolvedType: DEC2 }] },
        { name: 'plainCheck', returnsResolvedType: STR, params: [{ name: 'q', resolvedType: STR }],
          protocol: { mq: { outbox: {}, inbox: {} }, wire: {}, outcomeMapping: [] } },
        { name: 'bareExtern' },
      ],
      externs: [],
    },
    behaviors: [
      { kind: 'slice', target: 'Order', layer: 'domain',
        theory: { tier: 'L1', logic: 'QF_UF', codegenChannel: 'deterministic' },
        rules: [
          { id: 'P1', command: 'PlaceOrder',
            guard: { kind: 'binary', op: 'and',
              left: cmp('>', vr('amount'), num('0')),
              right: { kind: 'host', name: 'allowed', args: [vr('orderId')] } },
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'OrderPlaced' },
              { kind: 'emit', modality: 'SHALL_NOT', event: 'OrderCancelled' },
              { kind: 'dispatch', modality: 'SHALL', target: 'Stock.ReserveStock' }] },
          { id: 'P2', command: 'PlaceOrder',
            guard: cmp('<=', vr('amount'), num('0')),
            actions: [{ kind: 'reject', modality: 'SHALL', code: 'BAD_AMOUNT' }] },
          { id: 'P3', command: 'PlaceOrder',
            guard: { kind: 'not', argument: cmp('>', vr('quantity'), num('100')) },
            actions: [{ kind: 'succeed-empty', modality: 'SHALL' }] },
          { id: 'P4', command: 'PlaceOrder',
            guard: cmp('==', vr('rush'), { kind: 'boolean', value: true }),
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'OrderPlaced' },
              { kind: 'reject', modality: 'SHALL', code: 'RUSH_DENIED' }] },
          { id: 'P5', command: 'PlaceOrder', guard: { kind: 'boolean', value: false }, actions: [] },
          { id: 'C1', command: 'CancelOrder',
            guard: cmp('!=', vr('orderId'), { kind: 'string', value: '' }),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'OrderCancelled' }] },
          { id: 'K1', command: 'PingOrder', guard: { kind: 'boolean', value: true },
            actions: [{ kind: 'reject', modality: 'SHALL', code: 'NO_PING' }] },
          { id: 'A1', command: 'AdjustOrder',
            guard: { kind: 'host', name: 'feeOk', args: [vr('money'), num('1.5', 1),
              { kind: 'string', value: 'x' }, { kind: 'boolean', value: false },
              { kind: 'member', object: vr('state'), field: 'amount' }] },
            actions: [
              { kind: 'succeed-empty', modality: 'SHALL_NOT' },
              { kind: 'emit', modality: 'SHALL', event: 'OrderPlaced' }] },
        ],
        eventPropagations: [
          { ruleId: 'P1', event: 'OrderPlaced', bindings: [
            { eventField: 'orderId', source: '@FROM_STATE', stateField: 'orderId' },
            { eventField: 'amount', source: '@CONSTANT', constValue: '7.50', eventFieldType: DEC2 },
            { eventField: 'quantity', source: '@CONSTANT', constValue: 2.7, eventFieldType: INT },
            { eventField: 'rush', source: '@CONSTANT', constValue: 0, eventFieldType: BOOL },
            { eventField: 'money', source: '@CONSTANT', constValue: '9.99', eventFieldType: rec('Money') },
            { eventField: 'address', source: '@PROPAGATED', paramName: 'address' },
            { eventField: 'note', source: '@PROPAGATED' },
            { eventField: 'tags', source: '@CONSTANT', constValue: null, eventFieldType: STR },
            { eventField: 'counts', source: '@CONSTANT', constValue: null, eventFieldType: INT },
          ] },
          { ruleId: 'P4', event: 'OrderPlaced', bindings: [
            { eventField: 'orderId', source: '@CONSTANT', constValue: null, eventFieldType: STR },
            { eventField: 'amount', source: '@CONSTANT', constValue: null, eventFieldType: DEC2 },
            { eventField: 'rush', source: '@CONSTANT', constValue: true, eventFieldType: BOOL },
          ] },
          { ruleId: 'ZZ', event: 'OrderPlaced', bindings: [] },
        ] },
      { kind: 'slice', target: 'Stock', layer: 'domain',
        theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
        rules: [
          { id: 'S1', command: 'ReserveStock', guard: cmp('>=', vr('available'), vr('quantity')),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'StockReserved' }] },
        ] },
      { target: 'PlaceOrderStory', layer: 'application', sourceFile: 'truth/place-order.ears',
        theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
        verification: { canonicalSha256: 'sha-mut-d3' }, externs: [], axioms: [],
        rules: [
          { id: 'R1', triggerKind: 'event', command: 'Stock.StockReserved',
            guard: { kind: 'member', object: vr('order'), property: 'amount' },
            actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }] },
          { id: 'R2', triggerKind: 'event', command: 'Order.OrderPlaced',
            actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Stock.ReserveStock' }] },
        ] },
      { target: 'Order.PlaceOrder', layer: 'domain', rules: [] },
      { target: 'Stock.ReserveStock', layer: 'domain', rules: [] },
      { target: 'Fulfillment', layer: 'application',
        rules: [{ id: 'R3', triggerKind: 'event', command: 'Order.OrderCancelled',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.CancelOrder' }] }] },
    ],
    eventFolds: [
      { aggregate: 'Order', event: 'OrderPlaced', assignments: [
        { field: 'amount', target: { segments: ['state', 'amount'] },
          value: { kind: 'arith', op: '+', left: vr('amount'), right: num('1') } },
        { field: 'quantity', target: { segments: ['quantity'] }, value: vr('quantity') },
        { field: 'address', target: { segments: ['address', 'city'] },
          value: { kind: 'string', value: 'Beijing' } },
        { field: 'money', target: { segments: ['money', 'amount'] }, value: num('3.25', 2) },
        { field: 'money', target: { segments: ['money', 'currency'] },
          value: { kind: 'string', value: 'USD' } },
        { field: 'price', target: { segments: ['price', 'amt'] }, value: num('4', 0) },
        { field: 'nested', target: { segments: ['nested', 'addr', 'city'] },
          value: { kind: 'string', value: 'Shanghai' } },
        { field: 'counts', target: { segments: ['counts'], index: { kind: 'string', value: 'k' } },
          value: num('2') },
        { field: 'note', target: { segments: ['note'] }, value: vr('note') },
      ] },
      { aggregate: 'Stock', event: 'StockReserved', assignments: [
        { field: 'available', target: { segments: ['available'] },
          value: { kind: 'arith', op: '-', left: vr('available'), right: vr('quantity') } },
      ] },
    ],
  };
}

function pluginDigest(canon, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-d3-'));
  try {
    const out = scalaStrictCodegenPlugin.generate(canon, { outDir: dir, packageName: 'example.shop', ...opts });
    const contents = out.files.map(rel => {
      const rp = typeof rel === 'string' ? rel : rel.path;
      return [rp, fs.readFileSync(path.isAbsolute(rp) ? rp : path.join(dir, rp), 'utf8')];
    });
    return digest([out.target, out.architecture, out.packageName, out.canonicalSha256, contents]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('round2 rich canonical: all emitters exact', () => {
  const c = rich(); const opts = { packageName: 'example.shop' };
  expectDigest('rich-policy-specs', derivePolicySpecs(c));
  expectDigest('rich-policy', emitV1PolicySuite(c, opts));
  expectDigest('rich-readside', emitV1ReadsideSuite(c, opts));
  expectDigest('rich-orch', emitV1OrchestrationSuite(c, opts));
  expectDigest('rich-blockc', emitV1BlockC(c, opts));
  expectDigest('rich-blockd', emitV1BlockD(c, opts));
  expectDigest('rich-apiauth', emitV1ApiAuthSuite(c, opts));
  expectDigest('rich-interfaces', emitStrictInterfacesAndAuthz(c, 'example.shop', 'net.imadz.common'));
  expectDigest('rich-pipelines', derivePipelineSpecs(c));
  expectDigest('rich-effects', deriveEffectSpecs(c));
  const diag = [];
  expectDigest('rich-mappings', resolveReadsideEventMappings(c.structures.readModels[0], c,
    { packageName: 'example.shop', diagnostics: diag }));
  expectDigest('rich-mappings-diag', diag);
});

test('round2 rich canonical: plugin tree exact', () => {
  expectDigest('rich-plugin', pluginDigest(rich()));
  expectDigest('rich-plugin-nokernel', pluginDigest(rich(), { includeCommonKernel: false }));
  const my = rich(); my.runtime = { sqlDialect: 'mysql' };
  expectDigest('rich-plugin-mysql', pluginDigest(my));
  expectDigest('rich-readside-mysql', emitV1ReadsideSuite(my, { packageName: 'example.shop' }));
  expectDigest('rich-blockd-mysql', emitV1BlockD(my, { packageName: 'example.shop' }));
});

test('round2 sparse/top-level variants exact', () => {
  const opts = { packageName: 'example.shop' };
  const variants = {
    bare: {},
    structuresOnly: { structures: {} },
    subdomainOnly: { subdomain: 'billing', structures: { aggregates: [] }, behaviors: [] },
    contextOnly: { context: 'shop', structures: { aggregates: [] } },
    topLevel: {
      pipelines: [{ name: 'top-flow', stages: ['a', { name: 'b' }] }],
      sagas: [{ name: 'top-saga', steps: ['StepOne', {}] }],
      effects: [{ name: 'top-effect', operations: ['run'] }],
      structures: { aggregates: [], stories: [], readModels: [] }, behaviors: [],
    },
    noAggCmds: {
      system: 'demo', context: 'shop',
      structures: {
        aggregates: [{ name: 'Ghost', aliases: ['ghost'] }],
        ports: [{ name: 'Api', operations: [
          { name: 'ping', callerKind: 'anonymous', authz: { mode: 'public' }, parameters: [] },
          { name: 'get', callerKind: 'human',
            authz: { mode: 'rbac', action: 'x:read', resource: { type: 'x', ownerField: 'ownerId' },
              entitlements: [{ code: 'vip' }], rowScope: { kind: 'tenant', matchField: 'tenantId' } },
            parameters: [fld('id', STR)] },
        ] }],
        stories: [], readModels: [],
      },
      behaviors: [],
    },
    sagaOnly: {
      system: 'demo', context: 'shop',
      structures: { aggregates: [], stories: [], readModels: [],
        sagas: [{ name: 'only-saga', steps: [{ name: 'one', outcomes: ['ok->continue'] }, 'two'] }] },
      behaviors: [],
    },
    effectOnly: {
      system: 'demo', context: 'shop',
      structures: { aggregates: [], stories: [], readModels: [],
        effects: [{ name: 'Effect', operations: ['run'] }] },
      behaviors: [],
    },
  };
  for (const [label, c] of Object.entries(variants)) {
    expectDigest(`sparse-${label}-readside`, emitV1ReadsideSuite(c, opts));
    expectDigest(`sparse-${label}-orch`, emitV1OrchestrationSuite(c, opts));
    expectDigest(`sparse-${label}-interfaces`,
      emitStrictInterfacesAndAuthz(c, 'example.shop', 'net.imadz.common'));
    expectDigest(`sparse-${label}-policy`, emitV1PolicySuite(c, opts));
    expectDigest(`sparse-${label}-blockc`, emitV1BlockC(c, opts));
    expectDigest(`sparse-${label}-blockd`, emitV1BlockD(c, opts));
    expectDigest(`sparse-${label}-apiauth`, emitV1ApiAuthSuite(c, opts));
    expectDigest(`sparse-${label}-pipelines`, derivePipelineSpecs(c));
    expectDigest(`sparse-${label}-effects`, deriveEffectSpecs(c));
  }
  expectDigest('sparse-bare-plugin', pluginDigest({}));
  expectDigest('sparse-top-plugin', pluginDigest(variants.topLevel));
});

test('round2 outcomes and fold expr matrices exact', () => {
  expectDigest('outcomes-matrix', [
    normalizeStepOutcomes(['ok->continue', 'denied->compensate', '->retry', 'a->', 'lonely', '', '  ']),
    normalizeStepOutcomes([{ code: 'x' }, { outcome: 'y', onOutcome: 'retry' }, { name: 'z', action: 'manual' },
      {}, { code: '', outcome: 'fallback' }, null, 7, 'ok']),
    normalizeStepOutcomes(undefined),
  ]);
  const nominalIdx = {
    exactByName: new Map([['Money', { name: 'Money', form: 'unit-decimal' }]]),
    voByName: new Map([['Address', { name: 'Address', fields: [fld('city', STR)] }]]),
  };
  const exprs = [
    vr('amount'), num('1.50', 2), { kind: 'string', value: 'x' }, { kind: 'boolean', value: true },
    { kind: 'arith', op: '+', left: vr('amount'), right: num('1') },
    { kind: 'arith', op: '-', left: vr('quantity'), right: vr('quantity') },
    { kind: 'arith', op: '*', left: vr('quantity'), right: num('2') },
    { kind: 'arith', op: '/', left: vr('amount'), right: num('2') },
    cmp('>', vr('amount'), num('0')),
    { kind: 'binary', op: 'and', left: cmp('>', vr('amount'), num('0')), right: vr('rush') },
    { kind: 'binary', op: 'or', left: vr('rush'), right: { kind: 'boolean', value: false } },
    { kind: 'not', argument: vr('rush') },
    { kind: 'member', object: vr('address'), property: 'city' },
    { kind: 'member', object: vr('state'), field: 'amount' },
    { kind: 'index', collection: vr('counts'), index: { kind: 'string', value: 'k' } },
    { kind: 'host', name: 'fee', args: [vr('amount')] },
    { kind: 'call', name: 'fee', args: [vr('amount')] },
    { kind: 'in', value: vr('status'), values: [{ kind: 'string', value: 'open' }] },
    { kind: 'wat' }, null, 'amount', 42,
  ];
  const out = exprs.map(expr => {
    try {
      return compileReadsideFoldExpr(expr, {
        targetType: DEC2,
        evFields: [fld('amount', DEC2), fld('quantity', INT), fld('rush', BOOL),
          fld('address', rec('Address')), fld('counts', map(STR, INT)), fld('status', STR)],
        rmFieldByStateField: new Map([['amount', 'amount'], ['quantity', 'quantity']]),
        baseExpr: 'base', nominalIdx,
      });
    } catch (e) { return `ERR:${e.message}`; }
  });
  expectDigest('fold-exprs', out);
  const agg = rich().structures.aggregates[0];
  expectDigest('host-decls-rich', collectAggregateHostFnDecls(agg, rich().behaviors, 'example.shop', nominalIdx));
  expectDigest('host-decls-none', collectAggregateHostFnDecls(agg, null, 'example.shop', null));
});

test('round2 interfaces helper matrices exact', () => {
  const nominal = new Map([['Money', { kind: 'exact', ex: { name: 'Money', form: 'unit-decimal' } }],
    ['Address', { kind: 'vo', vo: { name: 'Address', fields: [fld('city', STR), fld('zip', INT)] } }]]);
  const fields = [
    { name: 'a' }, { name: 'b', type: 'Int' }, { name: 'c', type: 'Decimal' },
    { name: 'd', type: 'Boolean' }, { name: 'e', type: 'Money' }, { name: 'f', type: null },
    fld('g', rec('Money')), fld('h', rec('Address')), fld('i', rec('Unknown')),
    fld('j', opt(rec('Money'))), fld('k', seq(rec('Address'))), fld('l', map(STR, rec('Money'))),
    fld('m', opt(STR)), fld('n', INT), fld('o', DEC2), fld('p', BOOL),
    { name: 'q', resolvedType: null }, { name: 'r', resolvedType: 'string' },
  ];
  expectDigest('disp-vo-matrix', fields.map(f => {
    try { return dispVoFieldExpr(f, nominal); } catch (e) { return `ERR:${e.message}`; }
  }));
  const eps = [
    [{ name: 'x' }, null, null], [{ name: 'x', resolvedType: null }, { name: 'y' }, null],
    [fld('x', rec('Money')), { name: 'y', matched: false }, 'fb'],
    [fld('x', opt(INT)), null, 'fb'], [fld('x', seq(STR)), { name: 'y' }, null],
  ];
  expectDigest('bridge-matrix', eps.map(([ep, tp, fb]) => {
    try { return renderBridgeExternCallArg(ep, tp, fb, nominal); } catch (e) { return `ERR:${e.message}`; }
  }));
});

// ---------- family guard matrices ----------
const prim = name => ({ form: 'primitive', name });
const nom = (context, name) => ({ form: 'nominal', context, name });
function deInput() {
  const f = (name, type, def) => ({ name, type, default: def, source: src });
  return {
    schemaVersion: 'truthsrc.domain-entity-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    aggregates: [
      { context: 'shop', name: 'Order', source: src, typedId: true, entityIdFields: ['orderId', 'tenantId'],
        fields: [
          f('orderId', prim('string'), { kind: 'string', value: '' }),
          f('tenantId', prim('string'), { kind: 'string', value: 't' }),
          f('amount', prim('decimal'), { kind: 'decimal', value: '0.00' }),
          f('money', nom('shop', 'Money'),
            { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '0.00', unit: 'CNY' }),
          f('price', nom('billing', 'Price'),
            { kind: 'nominal-exact-decimal', context: 'billing', name: 'Price', amount: '1.5' }),
          f('maybeMoney', { form: 'optional', element: nom('shop', 'Money') },
            { kind: 'optional', present: true, value:
              { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '1', unit: 'CNY' } }),
          f('maybePrice', { form: 'optional', element: nom('billing', 'Price') },
            { kind: 'optional', present: false }),
          f('moneySeq', { form: 'sequence', element: nom('shop', 'Money') },
            { kind: 'sequence', elements: [
              { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '2', unit: 'USD' }] }),
          f('priceMap', { form: 'map', key: nom('billing', 'Price'), value: prim('string') },
            { kind: 'map', entries: [{ key:
              { kind: 'nominal-exact-decimal', context: 'billing', name: 'Price', amount: '3' },
              value: { kind: 'string', value: 'v' } }] }),
          f('moneyMap', { form: 'map', key: prim('string'), value: nom('shop', 'Money') },
            { kind: 'map', entries: [{ key: { kind: 'string', value: 'k' }, value:
              { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '4', unit: 'CNY' } }] }),
          f('sku', nom('billing', 'Sku'),
            { kind: 'nominal-wrapper', context: 'billing', name: 'Sku', inner: { kind: 'string', value: 's' } }),
          f('addr', nom('billing', 'Address'),
            { kind: 'nominal-record', context: 'billing', name: 'Address',
              args: [{ kind: 'nominal-wrapper', context: 'shop', name: 'Sku',
                inner: { kind: 'string', value: 'x' } }] }),
        ],
        events: [
          { name: 'OrderPlaced', source: src, slots: [
            { name: 'orderId', valueType: prim('string') },
            { name: 'money', valueType: nom('shop', 'Money') },
            { name: 'invoice', valueType: nom('billing', 'InvoiceRef') },
            { name: 'maybe', valueType: { form: 'optional', element: nom('shop', 'Money') } },
            { name: 'seq', valueType: { form: 'sequence', element: nom('billing', 'Price') } },
            { name: 'map', valueType: { form: 'map', key: nom('shop', 'Money'), value: nom('billing', 'Price') } },
          ] },
        ] },
      { context: 'billing', name: 'Invoice', source: src,
        fields: [f('invoiceId', prim('string'), { kind: 'string', value: '' })], events: [] },
    ],
  };
}

test('round2 domain-entity: guard matrix + render variants exact', () => {
  expectDigest('de-rich3', domainEntity.renderDomainEntityFiles(deInput()));
  const four = deInput(); four.aggregates[0].fields = four.aggregates[0].fields.slice(0, 4);
  expectDigest('de-four-fields', domainEntity.renderDomainEntityFiles(four));
  const five = deInput(); five.aggregates[0].fields = five.aggregates[0].fields.slice(0, 5);
  expectDigest('de-five-fields', domainEntity.renderDomainEntityFiles(five));
  const long = deInput();
  long.aggregates[0].fields = [0, 1, 2].map(i => ({
    name: `veryLongFieldNameNumber${i}WithExtraPadding`, type: prim('string'),
    default: { kind: 'string', value: '' }, source: src }));
  expectDigest('de-long-fields', domainEntity.renderDomainEntityFiles(long));
  const badSources = [null, 'x', [], 42, { document: 7, pointer: '/x' }, { document: '', pointer: '/x' },
    { document: 'd', pointer: 7 }, { document: 'd', pointer: '' }, { document: 'd' }, { pointer: '/x' }];
  badSources.forEach((bad, i) => {
    const x = deInput(); x.aggregates[0].source = bad;
    expectError(`de-source-${i}`, () => domainEntity.family.checkInput(x));
    const y = deInput(); y.aggregates[0].fields[0].source = bad;
    expectError(`de-field-source-${i}`, () => domainEntity.family.checkInput(y));
    const z = deInput(); z.aggregates[0].events[0].source = bad;
    expectError(`de-event-source-${i}`, () => domainEntity.family.checkInput(z));
  });
  const badObjs = [null, 'x', [], 42];
  badObjs.forEach((bad, i) => {
    const cases = [
      ['de-input', x => x, () => domainEntity.family.checkInput(bad)],
      ['de-agg', x => { x.aggregates[0] = bad; }],
      ['de-field', x => { x.aggregates[0].fields[0] = bad; }],
      ['de-type', x => { x.aggregates[0].fields[0].type = bad; }],
      ['de-default', x => { x.aggregates[0].fields[0].default = bad; }],
      ['de-event', x => { x.aggregates[0].events[0] = bad; }],
      ['de-slot', x => { x.aggregates[0].events[0].slots[0] = bad; }],
      ['de-slot-type', x => { x.aggregates[0].events[0].slots[0].valueType = bad; }],
      ['de-map-entry', x => { x.aggregates[0].fields[9].default.entries[0] = bad; }],
    ];
    for (const [label, mutate, direct] of cases) {
      if (direct) { expectError(`${label}-${i}`, direct); continue; }
      const x = deInput(); mutate(x);
      expectError(`${label}-${i}`, () => domainEntity.family.checkInput(x));
    }
  });
});

function irInput() {
  const ref = (scope, name) => ({ op: 'ref', scope, name });
  return {
    schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    aggregates: [
      { context: 'shop', aggregate: 'Order', package: 'example.shop', name: 'Order', source: src,
        commands: [
          { command: 'PlaceOrder', source: src,
            parameters: [
              { name: 'orderId', valueType: prim('string') },
              { name: 'amount', valueType: prim('decimal') },
              { name: 'money', valueType: nom('shop', 'Money') },
              { name: 'invoice', valueType: nom('billing', 'InvoiceRef') },
              { name: 'maybeMoney', valueType: { form: 'optional', element: nom('shop', 'Money') } },
              { name: 'priceSeq', valueType: { form: 'sequence', element: nom('billing', 'Price') } },
              { name: 'mixedMap', valueType: { form: 'map', key: nom('shop', 'Money'), value: nom('billing', 'Price') } },
            ],
            guards: [
              { source: src, text: '!(p.amount > BigDecimal(0))',
                outcome: { kind: 'reject', code: 'BAD_AMOUNT', message: 'positive' } },
              { source: src, text: 'state.status == "closed (x)"',
                outcome: { kind: 'reject', code: 'CLOSED' } },
              { source: src, text: '(state.a && (state.b || state.c))',
                outcome: { kind: 'succeed-empty' } },
            ],
            emitGuard: { text: 'state.status == "open"', source: src },
            events: [{ name: 'OrderPlaced', slots: [
              { producer: ref('parameter', 'orderId') },
              { producer: { op: 'add', arithmetic: 'primitive', left: ref('parameter', 'amount'),
                right: ref('state-field', 'balance') } },
              { producer: { op: 'subtract', arithmetic: 'nominal', left: ref('parameter', 'money'),
                right: ref('parameter', 'money') } },
              { producer: { op: 'host', name: 'ComputeFee' } },
            ] }] },
          { command: 'Ping', source: src, parameters: [], guards: [],
            events: [{ name: 'OrderPinged', slots: [] }] },
        ],
        eventPostconditions: [
          { event: 'OrderPlaced', checks: [
            { slot: 'orderId', kind: 'non-null', code: 'NULL_ID', message: 'id required' }] },
        ] },
    ],
  };
}

test('round2 invariant-rules: guard matrix + render variants exact', () => {
  expectDigest('ir-rich3', invRules.renderInvariantRuleFiles(irInput()));
  const four = irInput(); four.aggregates[0].commands[0].parameters =
    four.aggregates[0].commands[0].parameters.slice(0, 4);
  expectDigest('ir-four-params', invRules.renderInvariantRuleFiles(four));
  const long = irInput();
  long.aggregates[0].commands[0].parameters = [0, 1, 2].map(i => ({
    name: `veryLongParameterNameNumber${i}WithPadding`, valueType: prim('string') }));
  expectDigest('ir-long-params', invRules.renderInvariantRuleFiles(long));
  const badSources = [null, 'x', [], 42, { document: 7, pointer: '/x' }, { document: '', pointer: '/x' },
    { document: 'd', pointer: 7 }, { document: 'd', pointer: '' }, { document: 'd' }, { pointer: '/x' }];
  badSources.forEach((bad, i) => {
    const x = irInput(); x.aggregates[0].source = bad;
    expectError(`ir-source-${i}`, () => invRules.family.checkInput(x));
    const y = irInput(); y.aggregates[0].commands[0].source = bad;
    expectError(`ir-cmd-source-${i}`, () => invRules.family.checkInput(y));
    const z = irInput(); z.aggregates[0].commands[0].guards[0].source = bad;
    expectError(`ir-guard-source-${i}`, () => invRules.family.checkInput(z));
  });
  const badObjs = [null, 'x', [], 42];
  badObjs.forEach((bad, i) => {
    const cases = [
      ['ir-agg', x => { x.aggregates[0] = bad; }],
      ['ir-cmd', x => { x.aggregates[0].commands[0] = bad; }],
      ['ir-param', x => { x.aggregates[0].commands[0].parameters[0] = bad; }],
      ['ir-param-type', x => { x.aggregates[0].commands[0].parameters[0].valueType = bad; }],
      ['ir-guard', x => { x.aggregates[0].commands[0].guards[0] = bad; }],
      ['ir-event', x => { x.aggregates[0].commands[0].events[0] = bad; }],
      ['ir-slot', x => { x.aggregates[0].commands[0].events[0].slots[0] = bad; }],
      ['ir-producer', x => { x.aggregates[0].commands[0].events[0].slots[0].producer = bad; }],
      ['ir-postcond', x => { x.aggregates[0].eventPostconditions[0] = bad; }],
      ['ir-check', x => { x.aggregates[0].eventPostconditions[0].checks[0] = bad; }],
    ];
    expectError(`ir-input-${i}`, () => invRules.family.checkInput(bad));
    for (const [label, mutate] of cases) {
      const x = irInput(); mutate(x);
      expectError(`${label}-${i}`, () => invRules.family.checkInput(x));
    }
  });
  const guardTexts = ['(state.a', 'state.a)', 'state.a == "unclosed', '((state.a))',
    'state.a == ")"', 'state.a == "("', 'f(state.a, g(state.b))', ''];
  guardTexts.forEach((text, i) => {
    const x = irInput(); x.aggregates[0].commands[0].guards[0].text = text;
    let out; try { out = invRules.renderInvariantRuleFiles(x); } catch (e) { out = `ERR:${e.message}`; }
    expectDigest(`ir-guard-text-${i}`, out);
  });
});

test('round2 addendum: isolated variants exact', () => {
  const opts = { packageName: 'example.shop' };
  // domain-entity: single-field aggregates so own-values import is decisive
  const deVariants = [
    ['own-nominal', nom('shop', 'Money'), { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '1', unit: 'CNY' }],
    ['other-nominal', nom('billing', 'Price'), { kind: 'nominal-exact-decimal', context: 'billing', name: 'Price', amount: '1' }],
    ['own-optional', { form: 'optional', element: nom('shop', 'Money') }, { kind: 'optional', present: false }],
    ['other-sequence', { form: 'sequence', element: nom('billing', 'Price') }, { kind: 'sequence', elements: [] }],
    ['own-map-key', { form: 'map', key: nom('shop', 'Money'), value: prim('string') }, { kind: 'map', entries: [] }],
    ['other-map-value', { form: 'map', key: prim('string'), value: nom('billing', 'Price') }, { kind: 'map', entries: [] }],
    ['own-wrapper-lit', prim('string'), { kind: 'nominal-wrapper', context: 'shop', name: 'Sku', inner: { kind: 'string', value: 's' } }],
    ['other-record-own-arg', prim('string'), { kind: 'nominal-record', context: 'billing', name: 'Address',
      args: [{ kind: 'nominal-wrapper', context: 'shop', name: 'Sku', inner: { kind: 'string', value: 's' } }] }],
    ['plain', prim('string'), { kind: 'string', value: '' }],
  ];
  for (const [label, type, def] of deVariants) {
    const x = deInput();
    x.aggregates = [{ context: 'shop', name: 'Solo', source: src,
      fields: [{ name: 'only', type, default: def, source: src }], events: [] }];
    expectDigest(`de-solo-${label}`, domainEntity.renderDomainEntityFiles(x));
  }
  const irVariants = [
    ['own-optional', { form: 'optional', element: nom('shop', 'Money') }],
    ['other-sequence', { form: 'sequence', element: nom('billing', 'Price') }],
    ['own-map-key', { form: 'map', key: nom('shop', 'Money'), value: prim('string') }],
    ['other-map-value', { form: 'map', key: prim('string'), value: nom('billing', 'Price') }],
    ['plain', prim('string')],
  ];
  for (const [label, type] of irVariants) {
    const x = irInput();
    x.aggregates[0].commands = [{ command: 'Solo', source: src,
      parameters: [{ name: 'only', valueType: type }], guards: [],
      events: [{ name: 'SoloDone', slots: [] }] }];
    delete x.aggregates[0].eventPostconditions;
    expectDigest(`ir-solo-${label}`, invRules.renderInvariantRuleFiles(x));
  }
  // interfaces: external-pdp / row-scope decisive variants
  const pdp = (authz, extra = {}) => ({
    system: 'demo', context: 'shop',
    structures: { aggregates: [], stories: [], readModels: [],
      ports: [{ name: 'Api', operations: [{ name: 'act', parameters: [fld('id', STR)], authz, ...extra }] }] },
    behaviors: [],
  });
  const pdpVariants = {
    ownerEnts: pdp({ mode: 'external-pdp', action: 'x:act', scope: 'tenant', policyRef: 'opa/x',
      resource: { type: 'x', ownerField: 'ownerId' },
      entitlements: [{ code: 'vip', matchParam: 'id' }, { code: 'beta' }] }, { callerKind: 'human' }),
    noOwnerNoEnts: pdp({ mode: 'external-pdp', resource: { type: 'x' } }),
    noResource: pdp({ mode: 'external-pdp', action: 'x:act' }, { callerKind: 'service' }),
    rbacRowNoKey: pdp({ mode: 'rbac', action: 'x:act', allowedRoles: ['ops'],
      resource: { type: 'x' }, rowScope: { kind: 'tenant', matchField: 'tenantId' },
      requiresEntitlement: [{ code: 'vip' }] }, { callerKind: 'human' }),
    rbacRowKey: pdp({ mode: 'rbac', action: 'x:act', allowedRoles: ['ops'],
      resource: { type: 'x', ownerField: 'ownerId', ownerPrincipalKey: 'uid' },
      rowScope: { kind: 'tenant', matchField: 'tenantId', principalKey: 'tid' } }, { callerKind: 'human' }),
    publicEnts: pdp({ mode: 'public', action: 'x:act', requiresEntitlement: [{ code: 'vip' }] },
      { callerKind: 'anonymous' }),
  };
  for (const [label, c] of Object.entries(pdpVariants)) {
    expectDigest(`pdp-${label}`, emitStrictInterfacesAndAuthz(c, 'example.shop', 'net.imadz.common'));
    expectDigest(`pdp-${label}-apiauth`, emitV1ApiAuthSuite(c, opts));
    expectDigest(`pdp-${label}-blockd`, emitV1BlockD(c, opts));
  }
  // readside identity synthesis + derived + untyped
  const rmVariant = (fields, extra = {}) => ({
    system: 'demo', context: 'shop',
    structures: { aggregates: rich().structures.aggregates, stories: [], exactTypes: rich().structures.exactTypes,
      valueObjects: rich().structures.valueObjects,
      readModels: [{ name: 'V', sourceAggregate: 'Order', fields, ...extra }] },
    behaviors: [], eventFolds: [],
  });
  const rmVariants = {
    noIdentity: rmVariant([fld('amount', DEC2, { source: 'stateField:amount' })]),
    idField: rmVariant([fld('id', STR, { source: 'stateField:orderId' }),
      fld('amount', DEC2, { source: 'stateField:amount' })]),
    xxxId: rmVariant([fld('customerId', STR, { source: 'stateField:orderId' }),
      fld('tenantId', STR, { source: 'stateField:tenantId' })]),
    tenantOnly: rmVariant([fld('tenantId', STR, { source: 'stateField:tenantId' })]),
    persistenceTaken: rmVariant([fld('persistenceId', INT, { source: 'stateField:quantity' }),
      fld('amount', DEC2, { source: 'stateField:amount' })]),
    derived: rmVariant([fld('orderId', STR, { source: 'aggregateIdentity' }),
      fld('total', DEC2, { source: 'derived:amount * 2' }),
      { name: 'raw', type: 'String' },
      fld('noFields', rec('NoFieldsVo'), { source: 'computed' }),
      fld('seqDec0', seq(DEC0), { source: 'computed' }),
      fld('optDec0', opt(DEC0), { source: 'computed' })],
      { queries: [{ name: 'q', parameters: [{ name: 'raw', type: 'String' }, fld('money', rec('Money'))] }] }),
  };
  for (const [label, c] of Object.entries(rmVariants)) {
    expectDigest(`rm-${label}`, emitV1ReadsideSuite(c, opts));
    const diag = [];
    expectDigest(`rm-${label}-map`, resolveReadsideEventMappings(c.structures.readModels[0], c,
      { packageName: 'example.shop', diagnostics: diag }));
    expectDigest(`rm-${label}-diag`, diag);
  }
  // fold expr extra node kinds
  const foldExprs = [
    { kind: 'none' }, { kind: 'string' }, { kind: 'number' }, { kind: 'boolean' },
    { kind: 'call', name: 'size', args: [vr('tags')] },
    { kind: 'call', name: 'size', args: [] },
    { kind: 'neg', argument: vr('amount') },
    { kind: 'arith', op: '+', left: { kind: 'none' }, right: vr('amount') },
    { kind: 'optional', value: vr('note') },
    { kind: 'some', value: vr('amount') },
  ];
  expectDigest('fold-exprs-2', foldExprs.map(expr => {
    try {
      return compileReadsideFoldExpr(expr, { targetType: DEC2,
        evFields: [fld('amount', DEC2), fld('tags', seq(STR)), fld('note', opt(STR))],
        rmFieldByStateField: new Map(), baseExpr: 'base', nominalIdx: null });
    } catch (e) { return `ERR:${e.message}`; }
  }));
  // orchestration derive decisive variants
  expectDigest('orch-derive-2', [
    derivePipelineSpecs({ structures: { sagas: [
      { name: 's1', steps: [{}, 'named-step', { compensation: 'X.Y' }] },
      { name: 's2', description: '', steps: [] }] } }),
    derivePipelineSpecs({ sagas: [{ name: 'top', steps: [{}] }] }),
    derivePipelineSpecs({ structures: { stories: [
      { name: 'A', dispatches: ['.'] }, { name: 'B', dispatches: [] }, { name: 'C' }] } }),
    deriveEffectSpecs({ effects: [{ name: 'top-effect', operations: ['run'] }] }),
    deriveEffectSpecs({ structures: { effects: [{ name: 'Effect' }] } }),
  ]);
  const orchC = rich();
  orchC.structures.aggregates.push({ name: 'NoCmds', externalProducers: [{ id: 'p1' }],
    deadlines: [{ name: 'dl', triggerCommand: 'Go', commandArgs: { rush: 'true', amount: 5 } }] });
  expectDigest('orch-nocmds', emitV1OrchestrationSuite(orchC, opts));
  // scala-domain: host decls matrix + plugin overwrite/profile/no-system
  const agg = rich().structures.aggregates[0];
  expectDigest('host-decls-matrix', collectAggregateHostFnDecls(agg, [
    { target: 'Order.PlaceOrder', rules: [
      { guard: { kind: 'host', name: 'h1', args: [null, vr('amount'), vr('nope'),
        { kind: 'member', object: vr('state'), field: 'amount' },
        { kind: 'member', object: vr('state'), field: 'nope' },
        num('2'), num('2.5', 1), { kind: 'number', value: '3' },
        { kind: 'string', value: 's' }, { kind: 'boolean', value: true }, { kind: 'wat' }] },
        post: [{ expr: { kind: 'host', name: 'h2', args: [] } }, { value: { kind: 'host', name: 'h3' } }, {}] },
      { expandedGuard: { kind: 'not', argument: { kind: 'host', name: 'h4', args: [] } } },
      {},
    ], axioms: [{ expr: { kind: 'host', name: 'h5', args: [vr('amount')] } }, {}] },
    { rules: [{ guard: { kind: 'binary', op: 'or', left: { kind: 'host', name: 'h6' },
      right: { kind: 'host', name: 'h7' } } }] },
    {},
  ], 'example.shop', null));
  const noSys = rich(); delete noSys.system; delete noSys.context; noSys.subdomain = 'billing';
  expectDigest('plugin-nosys', pluginDigest(noSys));
  expectDigest('plugin-profile', pluginDigest(rich(), { runtimeProfile: 'scala213-akka' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-d3-twice-'));
  try {
    const first = scalaStrictCodegenPlugin.generate(rich(), { outDir: dir, packageName: 'example.shop' });
    const second = scalaStrictCodegenPlugin.generate(rich(),
      { outDir: dir, packageName: 'example.shop', overwriteCloze: true });
    const third = scalaStrictCodegenPlugin.generate(rich(),
      { outDir: dir, packageName: 'example.shop', overwriteCloze: false });
    const writtenShape = out => (out.written ?? []).map(w => [w.path, w.skippedExisting]).sort();
    const fileList = out => out.files.map(f => (typeof f === 'string' ? f : f.path)).sort();
    expectDigest('plugin-twice', [fileList(first), fileList(second), fileList(third),
      writtenShape(second), writtenShape(third)]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
