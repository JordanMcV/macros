import type { NormalisedServing } from "./food.ts";

// Household portions for common CoFID foods, so a generic food can be logged as "1 egg" instead of
// grams. CoFID gives values per 100 g of the edible part, so each weight is the edible weight: an
// egg without its shell, a banana without its skin. A "weighed with ..." food is the exception: its
// values are per 100 g as weighed, so its portion is the whole weight. The weights are typical UK
// averages, accurate to about 10 percent. Each key is stable per food, so a changed weight retires the
// old serving and keeps old diary entries as they were.
type Portion = readonly [key: string, label: string, grams: number];

const TSP = (grams: number): Portion => ["tsp", "1 teaspoon", grams];
const TBSP = (grams: number): Portion => ["tbsp", "1 tablespoon", grams];

const MEDIUM_EGG: Portion = ["medium", "1 medium egg", 50];
const LARGE_EGG: Portion = ["large", "1 large egg", 58];
const MEDIUM_SLICE: Portion = ["slice-medium", "1 medium slice", 36];
const THICK_SLICE: Portion = ["slice-thick", "1 thick slice", 44];
const MEDIUM_TOAST: Portion = ["slice-medium", "1 medium slice", 30];
const THICK_TOAST: Portion = ["slice-thick", "1 thick slice", 37];
const ROLL: Portion = ["roll", "1 roll", 60];
const BACK_RASHER: Portion = ["rasher", "1 rasher", 25];
const COOKED_SAUSAGE: Portion = ["sausage", "1 sausage", 45];
const RAW_SAUSAGE: Portion = ["sausage", "1 sausage", 57];
const FISH_FINGER: Portion = ["finger", "1 fish finger", 28];
const OIL: Portion[] = [["tsp", "1 teaspoon", 4.5], TBSP(14)];
const SPREAD: Portion[] = [TSP(5), TBSP(14)];
const JAM: Portion[] = [TSP(7), TBSP(20)];
const SUGAR: Portion[] = [TSP(4), TBSP(12)];
const FLOUR: Portion[] = [TBSP(10)];
const SIRLOIN: Portion = ["steak", "1 steak (8 oz raw)", 170];
const FRUIT_YOGURT: Portion = ["pot", "1 pot", 125];

const PORTIONS: ReadonlyArray<readonly [codes: readonly string[], portions: readonly Portion[]]> = [
  // Eggs
  [
    ["12-937", "12-940", "12-943", "12-944", "12-962"],
    [MEDIUM_EGG, LARGE_EGG],
  ],
  [["12-938", "12-941"], [["white", "1 egg white", 33]]],
  [["12-939", "12-942"], [["yolk", "1 egg yolk", 17]]],
  [["12-920"], [["egg", "1 duck egg", 70]]],
  [["12-815"], [["egg", "1 quail egg", 9]]],

  // Fruit
  [["14-319"], [["apple", "1 apple", 140]]],
  [["14-346"], [["apple", "1 apple (with core)", 160]]],
  [["14-362"], [["apple", "1 cooking apple, peeled and cored", 180]]],
  [["14-318"], [["banana", "1 banana", 100]]],
  [["14-347"], [["banana", "1 banana (with skin)", 150]]],
  [["14-327"], [["orange", "1 orange", 160]]],
  [["14-360"], [["orange", "1 orange (with peel)", 210]]],
  [["14-326"], [["fruit", "1 satsuma or clementine", 60]]],
  [["14-348"], [["fruit", "1 satsuma or clementine (with peel)", 80]]],
  [["14-321"], [["pear", "1 pear", 160]]],
  [["14-361"], [["pear", "1 pear (with core)", 180]]],
  [["14-365"], [["pear", "1 pear, peeled and cored", 150]]],
  [["14-299"], [["peach", "1 peach", 140]]],
  [["14-312"], [["peach", "1 peach (with stone)", 150]]],
  [["14-380"], [["nectarine", "1 nectarine", 140]]],
  [["14-381"], [["nectarine", "1 nectarine (with stone)", 150]]],
  [["14-372", "14-220"], [["plum", "1 plum", 55]]],
  [["14-374", "14-221"], [["plum", "1 plum (with stone)", 60]]],
  [["14-025"], [["apricot", "1 apricot", 40]]],
  [["14-026"], [["apricot", "1 apricot (with stone)", 45]]],
  [["14-031", "14-392"], [["apricot", "1 apricot", 8]]],
  [["14-371"], [["kiwi", "1 kiwi", 60]]],
  [["14-373"], [["kiwi", "1 kiwi (with skin)", 70]]],
  [["14-378"], [["mango", "1 mango", 200]]],
  [["14-379"], [["mango", "1 mango (with skin and stone)", 300]]],
  [
    ["14-386", "14-039"],
    [
      ["half", "Half an avocado", 50],
      ["avocado", "1 avocado", 100],
    ],
  ],
  [["14-387", "14-040"], [["avocado", "1 avocado (with skin and stone)", 145]]],
  [["14-128"], [["lemon", "1 lemon", 100]]],
  [["14-131"], [["lime", "1 lime", 45]]],
  [["14-384"], [["half", "Half a grapefruit", 120]]],
  [
    ["14-394"],
    [
      ["date", "1 date", 8],
      ["medjool", "1 Medjool date", 20],
    ],
  ],
  [["14-091"], [["fig", "1 fig", 50]]],
  [["14-092", "14-395"], [["fig", "1 fig", 20]]],
  [["14-324"], [["strawberry", "1 strawberry", 12]]],
  [["14-350", "14-322", "14-323"], [["grape", "1 grape", 5]]],
  [["14-382"], [["cherry", "1 cherry", 6]]],
  [["14-376"], [["slice", "1 slice", 80]]],
  [["14-354", "14-339", "14-159"], [["slice", "1 slice", 150]]],
  [["14-296"], [["slice", "1 slice", 200]]],
  [["14-340"], [["olive", "1 olive", 4]]],

  // Vegetables
  [["13-499"], [["onion", "1 medium onion", 150]]],
  [["13-342"], [["shallot", "1 shallot", 30]]],
  [["13-352"], [["onion", "1 spring onion", 15]]],
  [["13-244"], [["clove", "1 clove", 4]]],
  [["13-517", "13-518"], [["tomato", "1 tomato", 85]]],
  [["13-519"], [["tomato", "1 cherry tomato", 15]]],
  [["13-318", "13-524", "13-526"], [["pepper", "1 pepper", 160]]],
  [["13-496", "13-497", "13-448"], [["carrot", "1 medium carrot", 70]]],
  [["13-489", "13-490", "13-605"], [["potato", "1 medium potato", 175]]],
  [
    ["13-491", "13-494"],
    [
      ["medium", "1 medium jacket potato", 180],
      ["large", "1 large jacket potato", 250],
    ],
  ],
  [["13-618", "13-495", "13-610"], [["potato", "1 new potato", 40]]],
  [["13-463"], [["potato", "1 medium sweet potato", 150]]],
  [["13-672"], [["potato", "1 medium sweet potato", 130]]],
  [["13-627"], [["courgette", "1 courgette", 200]]],
  [["13-624"], [["leek", "1 leek", 150]]],
  [["13-505"], [["mushroom", "1 mushroom", 15]]],
  [["13-636"], [["stick", "1 stick", 40]]],
  [["13-606", "13-623"], [["cob", "1 cob", 200]]],
  [["13-633"], [["beetroot", "1 beetroot", 60]]],
  [["13-530"], [["can", "1 can", 400]]],
  [
    ["13-532", "13-535", "13-578"],
    [
      ["half-can", "Half a can", 207],
      ["can", "1 can", 415],
    ],
  ],

  // Bread and bakery
  [
    ["11-980", "11-1145", "11-971", "11-981", "11-972", "11-1003"],
    [MEDIUM_SLICE, THICK_SLICE],
  ],
  [
    ["11-1001", "11-1136", "11-982", "11-1004"],
    [MEDIUM_TOAST, THICK_TOAST],
  ],
  [["11-977", "11-979", "11-947", "11-976"], [["slice", "1 slice", 40]]],
  [["11-1006", "11-985", "11-983", "11-1144", "11-986", "11-984"], [ROLL]],
  [["11-970"], [["bagel", "1 bagel", 85]]],
  [["11-989"], [["crumpet", "1 crumpet", 50]]],
  [["11-541"], [["muffin", "1 muffin", 65]]],
  [["11-542"], [["muffin", "1 muffin", 60]]],
  [["11-988"], [["croissant", "1 croissant", 50]]],
  [
    ["11-974"],
    [
      ["mini", "1 mini pitta", 30],
      ["pitta", "1 pitta", 60],
    ],
  ],
  [
    ["11-973"],
    [
      ["mini", "1 mini naan", 65],
      ["naan", "1 naan", 130],
    ],
  ],
  [
    ["11-925"],
    [
      ["mini", "1 mini wrap", 30],
      ["wrap", "1 wrap", 62],
    ],
  ],
  [["11-987"], [["chapati", "1 chapati", 55]]],
  [["11-459"], [["chapati", "1 chapati", 45]]],
  [["11-1084"], [["bun", "1 bun", 70]]],
  [["11-827", "11-993"], [["scone", "1 scone", 60]]],
  [["11-849"], [["doughnut", "1 doughnut", 75]]],
  [["11-850"], [["doughnut", "1 doughnut", 60]]],
  [["11-737", "11-738"], [["muffin", "1 muffin", 100]]],
  [["11-848"], [["pie", "1 mince pie", 55]]],
  [["11-1143", "11-1141", "11-1142"], [["pancake", "1 pancake", 60]]],

  // Biscuits, cereals, and snacks
  [["11-739"], [["cake", "1 Jaffa cake", 12]]],
  [["11-799", "11-803"], [["biscuit", "1 biscuit", 15]]],
  [["11-807"], [["biscuit", "1 biscuit", 17]]],
  [["11-797"], [["biscuit", "1 biscuit", 8]]],
  [["11-798"], [["biscuit", "1 biscuit", 10]]],
  [["11-813"], [["biscuit", "1 biscuit", 12]]],
  [["11-804"], [["biscuit", "1 biscuit", 18]]],
  [["11-815"], [["cookie", "1 cookie", 10]]],
  [["11-816"], [["cookie", "1 cookie", 55]]],
  [["11-802"], [["finger", "1 finger", 20]]],
  [["11-823"], [["oatcake", "1 oatcake", 10]]],
  [["11-822"], [["crispbread", "1 crispbread", 10]]],
  [["11-826"], [["breadstick", "1 breadstick", 5]]],
  [["11-773", "11-774"], [["biscuit", "1 biscuit", 19]]],
  [["11-788"], [["portion", "1 portion", 40]]],
  [["11-819", "11-818"], [["bar", "1 bar", 30]]],
  [["11-814", "11-1128"], [["flapjack", "1 flapjack", 60]]],
  [["17-671", "17-693"], [["bag", "1 bag", 25]]],
  [
    ["17-648"],
    [
      ["chunk", "1 chunk", 8],
      ["bar", "1 bar", 45],
    ],
  ],
  [["12-507"], [["cone", "1 cone", 60]]],
  [["12-510"], [["bar", "1 bar", 75]]],
  [["12-508", "12-509"], [["scoop", "1 scoop", 50]]],
  [["14-896"], [["nut", "1 almond", 1.2]]],
  [["14-879"], [["half", "1 walnut half", 3]]],
  [["14-871"], [["nut", "1 Brazil nut", 4]]],

  // Dairy
  [["12-346", "12-348", "12-548"], [["slice", "1 slice", 20]]],
  [["12-360"], [["ball", "1 ball", 125]]],
  [["12-526"], [TBSP(5)]],
  [["12-380", "12-375", "12-377", "12-532"], [FRUIT_YOGURT]],

  // Meat and fish
  [["19-497", "19-646"], [["rasher", "1 rasher", 30]]],
  [["19-500", "19-498", "19-645", "19-659", "19-647", "19-660", "19-009", "19-502"], [BACK_RASHER]],
  [["19-499", "19-501", "19-016"], [["rasher", "1 rasher", 20]]],
  [["19-018", "19-504"], [["rasher", "1 rasher", 12]]],
  [["19-649"], [["rasher", "1 rasher", 40]]],
  [["19-503", "19-648"], [["rasher", "1 rasher", 30]]],
  [["19-510", "19-656"], [RAW_SAUSAGE]],
  [
    ["19-509", "19-512", "19-654", "19-655", "19-511", "19-662", "19-489", "19-653", "15-658"],
    [COOKED_SAUSAGE],
  ],
  [["19-651", "19-492"], [["burger", "1 quarter-pound burger", 113]]],
  [["19-546", "19-491", "19-490"], [["burger", "1 quarter-pound burger", 85]]],
  [["19-493"], [["burger", "1 burger", 215]]],
  [["19-545"], [["burger", "1 burger", 120]]],
  [["19-544"], [["burger", "1 burger", 105]]],
  [["19-487"], [["burger", "1 burger", 200]]],
  [["19-514"], [["burger", "1 burger", 290]]],
  [["18-323", "18-324"], [["breast", "1 breast", 130]]],
  [["18-290"], [["breast", "1 breast fillet", 160]]],
  [["18-335"], [["drumstick", "1 drumstick", 60]]],
  [["18-336"], [["drumstick", "1 drumstick (with bone)", 90]]],
  [["18-317"], [["thigh", "1 thigh", 80]]],
  [["18-318"], [["thigh", "1 thigh (with bone)", 110]]],
  [["19-541"], [["wing", "1 wing", 30]]],
  [["19-652"], [["wing", "1 wing (with bone)", 45]]],
  [["18-065"], [["steak", "1 steak (8 oz)", 227]]],
  [["18-067", "18-069", "18-071", "18-073", "18-075"], [SIRLOIN]],
  [["18-535", "18-534"], [["chop", "1 chop", 110]]],
  [["18-477"], [["chop", "1 chop", 70]]],
  [["18-496"], [["chop", "1 chop (with bone)", 95]]],
  [["19-496", "19-538", "19-543"], [["slice", "1 slice", 15]]],
  [["16-405", "16-444", "16-445", "16-371", "16-406"], [FISH_FINGER]],
  [["16-356", "16-360"], [["fillet", "1 fillet", 120]]],
  [["16-359", "16-357", "16-485", "16-486"], [["fillet", "1 fillet", 100]]],
  [["16-372"], [["fillet", "1 fillet", 130]]],
  [["16-373", "16-466"], [["fillet", "1 fillet", 115]]],
  [["16-368", "16-427", "16-428"], [["portion", "1 portion", 200]]],
  [["16-369", "16-370"], [["fillet", "1 fillet", 125]]],
  [["16-389", "16-384"], [["prawn", "1 prawn", 8]]],
  [["16-387"], [["prawn", "1 prawn", 10]]],

  // Spoon measures, level
  [["17-038", "17-041", "17-045", "17-686", "17-031", "17-043", "17-033"], OIL],
  [["17-685", "17-661", "17-655", "17-656"], SPREAD],
  [["17-073", "17-688", "17-075", "17-078"], JAM],
  [["17-063", "17-060", "17-061"], SUGAR],
  [["17-062"], [TBSP(8)]],
  [
    ["17-050", "17-065"],
    [TSP(7), TBSP(20)],
  ],
  [["14-892"], [TSP(5), TBSP(16)]],
  [["17-659"], [TBSP(18)]],
  [["17-654", "17-679"], [TBSP(15)]],
  [["17-709"], [TBSP(15)]],
  [["17-721"], [TSP(6), TBSP(18)]],
  [["17-364", "17-365"], [TSP(5)]],
  [["17-622", "17-623"], [TBSP(15)]],
  [["17-367"], [TSP(6)]],
  [["12-545"], [TBSP(6)]],
  [["11-886", "11-888", "11-887", "11-889"], FLOUR],
];

export const COFID_PORTIONS: ReadonlyMap<string, readonly NormalisedServing[]> = (() => {
  const byCode = new Map<string, NormalisedServing[]>();
  for (const [codes, portions] of PORTIONS) {
    for (const code of codes) {
      if (byCode.has(code)) throw new Error(`CoFID portions list ${code} twice`);
      byCode.set(
        code,
        portions.map(([key, label, grams]) => ({ key, label, amount: 1, unit: "item", grams, ml: null })),
      );
    }
  }
  return byCode;
})();
